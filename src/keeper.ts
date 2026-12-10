import { createHash } from "node:crypto";
import { nativeToScVal, type Keypair } from "@stellar/stellar-sdk";
import type { ArtifactChange, ArtifactResolver } from "./artifacts.ts";
import type { JobRow, Store } from "./db.ts";
import type { Logger } from "./logger.ts";
import { ContractError, OutcomeUnknownError, type SorobanGateway } from "./soroban.ts";
import { CircuitOpenError, PermanentError, sleep } from "./retry.ts";

export interface VaultState {
  version: number;
  idle: bigint;
  deployed: bigint;
  target_bps: number;
  rebalances: bigint;
}

/**
 * Deterministic idempotency key: "the (n+1)-th rebalance of contract X".
 * Restarts, retries, the HTTP trigger and even a second keeper replica all
 * compute the same job_id for the same state, and the contract accepts each
 * job_id exactly once, so a rebalance can never be applied twice.
 */
export function deriveJobId(contractId: string, rebalances: bigint | number): bigint {
  const h = createHash("sha256").update(`${contractId}:${rebalances}`).digest();
  return h.readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn;
}

export function driftBps(s: VaultState): number {
  const total = s.idle + s.deployed;
  if (total <= 0n) return 0;
  const target = (total * BigInt(s.target_bps)) / 10_000n;
  const diff = s.deployed > target ? s.deployed - target : target - s.deployed;
  return Number((diff * 10_000n) / total);
}

export class Keeper {
  lastRunAt?: string;
  lastState?: VaultState & { contractId: string };
  lastError?: string;
  private inFlight = new Map<string, Promise<JobRow>>();
  private readonly gw: SorobanGateway;
  private readonly store: Store;
  private readonly resolver: ArtifactResolver;
  private readonly signer: Keypair;
  private readonly log: Logger;
  private readonly intervalMs: number;
  private readonly thresholdBps: number;

  constructor(opts: {
    gw: SorobanGateway;
    store: Store;
    resolver: ArtifactResolver;
    signer: Keypair;
    log: Logger;
    intervalMs: number;
    thresholdBps: number;
  }) {
    this.gw = opts.gw;
    this.store = opts.store;
    this.resolver = opts.resolver;
    this.signer = opts.signer;
    this.log = opts.log;
    this.intervalMs = opts.intervalMs;
    this.thresholdBps = opts.thresholdBps;
    this.resolver.on("change", (c: ArtifactChange) => this.onArtifactChange(c));
  }

  private onArtifactChange(c: ArtifactChange) {
    if (c.kind === "redeploy" && c.previous) {
      for (const j of this.store.unfinishedJobs()) {
        if (j.contract_id === c.previous.contractId) {
          this.store.updateJob(j.job_id, { status: "skipped", last_error: `superseded by redeploy to ${c.current.contractId}` });
        }
      }
      this.log.warn("keeper switched to redeployed contract", { from: c.previous.contractId, to: c.current.contractId });
    }
    if (c.kind === "in-place-upgrade") {
      this.log.info("keeper continues on same contract ID after in-place upgrade", { contractId: c.current.contractId });
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    await this.resumeUnfinished();
    while (!signal.aborted) {
      try {
        await this.tick();
        this.lastError = undefined;
      } catch (e) {
        const msg = (e as Error).message;
        if (msg.replace(/\d+/g, "#") !== this.lastError?.replace(/\d+/g, "#")) this.log.error("keeper tick failed (will retry next interval)", { error: msg });
        this.lastError = msg;
      }
      await sleep(this.intervalMs);
    }
  }

  /** Crash recovery: re-drive jobs left pending/submitted by a previous process. */
  async resumeUnfinished(): Promise<void> {
    const jobs = this.store.unfinishedJobs();
    if (jobs.length) this.log.warn("resuming unfinished jobs from previous run", { count: jobs.length });
    for (const j of jobs) {
      if (j.contract_id !== this.resolver.current().contractId) {
        this.store.updateJob(j.job_id, { status: "skipped", last_error: "contract no longer current" });
        continue;
      }
      await this.execute(BigInt(j.job_id), j.contract_id, j.source).catch(() => {});
    }
  }

  async readState(contractId: string): Promise<VaultState> {
    return this.gw.read<VaultState>(contractId, "state");
  }

  async tick(): Promise<JobRow | null> {
    const { contractId } = this.resolver.current();
    const state = await this.readState(contractId);
    this.lastState = { ...state, contractId };
    this.lastRunAt = new Date().toISOString();
    const drift = driftBps(state);
    if (drift < this.thresholdBps) {
      this.log.debug("vault on target", { drift, version: state.version });
      return null;
    }
    const jobId = deriveJobId(contractId, state.rebalances);
    this.log.info("drift above threshold, rebalancing", { driftBps: drift, version: state.version, jobId: jobId.toString() });
    return this.execute(jobId, contractId, "auto");
  }

  /** Manual trigger (HTTP). Same deterministic job id as the auto keeper. */
  async trigger(source: string): Promise<{ jobId: bigint; contractId: string }> {
    const { contractId } = this.resolver.current();
    const state = await this.readState(contractId);
    return { jobId: deriveJobId(contractId, state.rebalances), contractId };
  }

  /** Idempotent job execution; concurrent callers for the same job share one promise. */
  execute(jobId: bigint, contractId: string, source: string): Promise<JobRow> {
    const key = jobId.toString();
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const p = this.executeInner(jobId, contractId, source).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private async executeInner(jobId: bigint, contractId: string, source: string): Promise<JobRow> {
    const id = jobId.toString();
    const row = this.store.ensureJob(id, contractId, source);
    if (row.status === "confirmed" || row.status === "deduplicated" || row.status === "skipped") {
      this.log.info("job already finished, not resubmitting", { jobId: id, status: row.status });
      return row;
    }
    const u64 = nativeToScVal(jobId, { type: "u64" });
    // Cheap pre-check: did a previous attempt (maybe from a crashed process) already land?
    if (await this.gw.read<boolean>(contractId, "job_done", [u64])) {
      this.store.updateJob(id, { status: "deduplicated", last_error: null });
      this.log.warn("job already executed on-chain; marked deduplicated", { jobId: id });
      return this.store.getJob(id)!;
    }
    this.store.updateJob(id, { status: "submitted", incAttempts: true });
    try {
      const res = await this.gw.invoke(contractId, "rebalance", [u64], this.signer);
      if (process.env.FAULT_CRASH_AFTER_SUBMIT === "1") {
        // Fault injection for the demo: the tx landed on-chain but we die before recording it.
        this.log.error("FAULT INJECTION: crashing after tx landed, before recording it", { jobId: id, tx: res.hash });
        process.exit(137);
      }
      this.store.updateJob(id, { status: "confirmed", tx_hash: res.hash, moved: String(res.returnValue), last_error: null });
      this.log.info("rebalance confirmed", { jobId: id, tx: res.hash, moved: String(res.returnValue), ledger: res.ledger });
    } catch (e) {
      if (e instanceof ContractError && e.code === "JobAlreadyProcessed") {
        this.store.updateJob(id, { status: "deduplicated", last_error: null });
        this.log.warn("contract rejected duplicate job (idempotency held)", { jobId: id });
      } else if (e instanceof ContractError && e.code === "NothingToRebalance") {
        this.store.updateJob(id, { status: "skipped", last_error: e.code });
      } else if (e instanceof OutcomeUnknownError) {
        this.store.updateJob(id, { status: "submitted", tx_hash: e.hash, last_error: e.message });
        this.log.warn("tx outcome unknown; will reconcile via job_done on next run", { jobId: id, tx: e.hash });
      } else if (e instanceof PermanentError) {
        this.store.updateJob(id, { status: "failed", last_error: e.message });
        this.log.error("job failed permanently", { jobId: id, error: e.message });
      } else {
        // transient / circuit open: leave pending, next tick or restart re-drives it with the SAME job id
        this.store.updateJob(id, { status: "pending", last_error: (e as Error).message });
        this.log.warn(e instanceof CircuitOpenError ? "RPC circuit open; job deferred" : "transient failure; job deferred", {
          jobId: id,
          error: (e as Error).message,
        });
      }
    }
    return this.store.getJob(id)!;
  }

  status() {
    return {
      address: this.signer.publicKey(),
      lastRunAt: this.lastRunAt,
      lastState: this.lastState,
      thresholdBps: this.thresholdBps,
      lastError: this.lastError ?? null,
    };
  }
}
