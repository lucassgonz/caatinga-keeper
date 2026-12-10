import { scValToNative, type rpc } from "@stellar/stellar-sdk";
import type { ArtifactResolver } from "./artifacts.ts";
import type { Store } from "./db.ts";
import type { Logger } from "./logger.ts";
import type { SorobanGateway } from "./soroban.ts";
import { sleep } from "./retry.ts";

const PAGE = 200;
const CURSOR_KEY = "indexer:cursor";

/**
 * Indexes every event of the vault contract, across its whole lifecycle:
 * the filter is rebuilt from the artifact resolver on every tick, so after a
 * redeploy the new contract ID is picked up automatically while the old ID
 * keeps being indexed (late events are not lost).
 *
 * Exactly-once storage: events are keyed by their RPC id (INSERT OR IGNORE)
 * and the cursor is committed in the same SQLite transaction as the rows, so
 * a crash at any point resumes without gaps or duplicates.
 */
export class Indexer {
  lastLedger = 0;
  lastRunAt?: string;
  lastError?: string;
  inserted = 0;
  private running = false;
  private readonly gw: SorobanGateway;
  private readonly store: Store;
  private readonly resolver: ArtifactResolver;
  private readonly log: Logger;
  private readonly intervalMs: number;
  private readonly startBack: number;

  constructor(opts: {
    gw: SorobanGateway;
    store: Store;
    resolver: ArtifactResolver;
    log: Logger;
    intervalMs: number;
    startLedgerBack: number;
  }) {
    this.gw = opts.gw;
    this.store = opts.store;
    this.resolver = opts.resolver;
    this.log = opts.log;
    this.intervalMs = opts.intervalMs;
    this.startBack = opts.startLedgerBack;
  }

  async run(signal: AbortSignal): Promise<void> {
    this.running = true;
    while (!signal.aborted) {
      let full = false;
      try {
        full = await this.tick();
        this.lastError = undefined;
      } catch (e) {
        const msg = (e as Error).message;
        if (msg.replace(/\d+/g, "#") !== this.lastError?.replace(/\d+/g, "#")) this.log.error("indexer tick failed (will retry)", { error: msg });
        this.lastError = msg;
      }
      if (!full) await sleep(this.intervalMs);
    }
    this.running = false;
  }

  /** Returns true when a full page was read (more may be waiting). */
  async tick(): Promise<boolean> {
    const ids = this.resolver.knownContractIds().slice(0, 5); // RPC limit: 5 ids per filter
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: ids }];
    const cursor = this.store.getKv(CURSOR_KEY);
    let res: rpc.Api.GetEventsResponse;
    try {
      res = cursor
        ? await this.gw.getEvents({ cursor, filters, limit: PAGE })
        : await this.gw.getEvents({ startLedger: await this.initialLedger(), filters, limit: PAGE });
    } catch (e) {
      // Cursor older than RPC retention window: restart from the oldest ledger the RPC still has.
      if (cursor && /cursor|startLedger|out of range|retention/i.test((e as Error).message)) {
        this.log.warn("indexer cursor expired, restarting from retention window", { error: (e as Error).message });
        this.store.setKv(CURSOR_KEY, "");
        return true;
      }
      throw e;
    }

    let newRows = 0;
    this.store.tx(() => {
      for (const ev of res.events) {
        const contractId = ev.contractId?.contractId() ?? "";
        const topics = ev.topic.map((t) => safeNative(t));
        const data = safeNative(ev.value);
        const type = typeof topics[0] === "string" ? (topics[0] as string) : "unknown";
        const inserted = this.store.insertEvent({
          id: ev.id,
          contractId,
          ledger: ev.ledger,
          ledgerClosedAt: ev.ledgerClosedAt,
          txHash: ev.txHash,
          type,
          topics,
          data,
          schema: schemaOf(type, data),
        });
        if (inserted) {
          newRows++;
          this.log.info(`event ${type}`, { ledger: ev.ledger, contract: contractId.slice(0, 8), schema: schemaOf(type, data), data });
        }
      }
      this.store.setKv(CURSOR_KEY, res.cursor);
    });
    this.inserted += newRows;
    this.lastLedger = res.latestLedger;
    this.lastRunAt = new Date().toISOString();
    return res.events.length >= PAGE;
  }

  private async initialLedger(): Promise<number> {
    const latest = await this.gw.latestLedger();
    return Math.max(1, latest - this.startBack);
  }

  status() {
    return {
      running: this.running,
      lastLedger: this.lastLedger,
      lastRunAt: this.lastRunAt,
      insertedThisRun: this.inserted,
      watching: this.resolver.knownContractIds().slice(0, 5),
      lastError: this.lastError ?? null,
    };
  }
}

function safeNative(v: any): unknown {
  try {
    return scValToNative(v);
  } catch {
    return v?.toXDR?.("base64") ?? null;
  }
}

/** Detects event payload shape so v1 and v2 events coexist in one table. */
export function schemaOf(type: string, data: unknown): string {
  if (type === "rebalanced" && data && typeof data === "object") {
    return "fee" in (data as object) ? "rebalanced@v2" : "rebalanced@v1";
  }
  return `${type}@v1`;
}
