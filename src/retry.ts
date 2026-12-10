import type { Logger } from "./logger.ts";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Error that must NOT be retried (bad input, contract-level rejection...). */
export class PermanentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "PermanentError";
  }
}

export class CircuitOpenError extends Error {
  constructor(name: string, retryInMs: number) {
    super(`circuit "${name}" is open; retry in ${Math.ceil(retryInMs / 1000)}s`);
    this.name = "CircuitOpenError";
  }
}

export interface RetryOptions {
  retries?: number;
  baseMs?: number;
  maxMs?: number;
  label: string;
  log?: Logger;
  /** Return false to stop retrying immediately. */
  isRetryable?: (err: unknown) => boolean;
}

export function isTransient(err: unknown): boolean {
  if (err instanceof PermanentError) return false;
  if (err instanceof CircuitOpenError) return false;
  const e = err as { code?: string; response?: { status?: number }; message?: string };
  const status = e?.response?.status;
  if (status !== undefined) return status === 408 || status === 429 || status >= 500;
  const msg = String(e?.message ?? err);
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|network|fetch failed|503|502|504|429|TRY_AGAIN_LATER/i.test(
    msg + " " + (e?.code ?? ""),
  );
}

/** Exponential backoff with full jitter. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const retries = opts.retries ?? 5;
  const base = opts.baseMs ?? 300;
  const max = opts.maxMs ?? 8_000;
  const retryable = opts.isRetryable ?? isTransient;
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !retryable(err)) throw err;
      const delay = Math.round(Math.random() * Math.min(max, base * 2 ** attempt));
      opts.log?.warn(`${opts.label} failed, retrying`, {
        attempt: attempt + 1,
        of: retries,
        delayMs: delay,
        error: (err as Error)?.message ?? String(err),
      });
      await sleep(delay);
      attempt++;
    }
  }
}

type BreakerState = "closed" | "open" | "half-open";

/** Classic circuit breaker: opens after N consecutive failures, probes after a cooldown. */
export class CircuitBreaker {
  readonly name: string;
  private failures = 0;
  private openedAt = 0;
  private stateValue: BreakerState = "closed";
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly log?: Logger;

  constructor(name: string, opts: { threshold?: number; cooldownMs?: number; log?: Logger } = {}) {
    this.name = name;
    this.threshold = opts.threshold ?? 5;
    this.cooldownMs = opts.cooldownMs ?? 15_000;
    this.log = opts.log;
  }

  get state(): BreakerState {
    if (this.stateValue === "open" && Date.now() - this.openedAt >= this.cooldownMs) {
      this.stateValue = "half-open";
    }
    return this.stateValue;
  }

  snapshot() {
    return { state: this.state, consecutiveFailures: this.failures };
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    const s = this.state;
    if (s === "open") throw new CircuitOpenError(this.name, this.cooldownMs - (Date.now() - this.openedAt));
    try {
      const out = await fn();
      if (this.stateValue !== "closed") this.log?.info(`circuit "${this.name}" closed (recovered)`);
      this.failures = 0;
      this.stateValue = "closed";
      return out;
    } catch (err) {
      if (isTransient(err)) {
        this.failures++;
        if (this.stateValue === "half-open" || this.failures >= this.threshold) {
          if (this.stateValue !== "open") {
            this.log?.error(`circuit "${this.name}" OPEN`, { failures: this.failures, cooldownMs: this.cooldownMs });
          }
          this.stateValue = "open";
          this.openedAt = Date.now();
        }
      }
      throw err;
    }
  }
}
