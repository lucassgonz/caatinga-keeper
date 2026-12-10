import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type JobStatus = "pending" | "submitted" | "confirmed" | "deduplicated" | "failed" | "skipped";

export interface JobRow {
  job_id: string;
  contract_id: string;
  status: JobStatus;
  attempts: number;
  tx_hash: string | null;
  moved: string | null;
  last_error: string | null;
  source: string;
  created_at: string;
  updated_at: string;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        id            TEXT PRIMARY KEY,          -- RPC event id: globally unique => idempotent inserts
        contract_id   TEXT NOT NULL,
        ledger        INTEGER NOT NULL,
        ledger_closed_at TEXT,
        tx_hash       TEXT,
        type          TEXT NOT NULL,
        topics        TEXT NOT NULL,
        data          TEXT NOT NULL,
        schema        TEXT NOT NULL              -- e.g. rebalanced@v1 / rebalanced@v2 (shape detected from payload)
      );
      CREATE INDEX IF NOT EXISTS events_type ON events(type, ledger);
      CREATE INDEX IF NOT EXISTS events_contract ON events(contract_id, ledger);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        job_id      TEXT PRIMARY KEY,            -- deterministic idempotency key, also sent on-chain
        contract_id TEXT NOT NULL,
        status      TEXT NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        tx_hash     TEXT,
        moved       TEXT,
        last_error  TEXT,
        source      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key        TEXT PRIMARY KEY,             -- HTTP Idempotency-Key header
        job_id     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lifecycle (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        at          TEXT NOT NULL,
        kind        TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        wasm_hash   TEXT,
        previous_id TEXT,
        previous_hash TEXT,
        onchain_version INTEGER,
        note        TEXT
      );
    `);
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getKv(k: string): string | undefined {
    const row = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined;
    return row?.v;
  }

  setKv(k: string, v: string): void {
    this.db.prepare("INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  /** Returns true if inserted, false if this event id was already stored. */
  insertEvent(e: {
    id: string;
    contractId: string;
    ledger: number;
    ledgerClosedAt: string;
    txHash: string;
    type: string;
    topics: unknown[];
    data: unknown;
    schema: string;
  }): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO events(id, contract_id, ledger, ledger_closed_at, tx_hash, type, topics, data, schema)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(e.id, e.contractId, e.ledger, e.ledgerClosedAt, e.txHash, e.type, json(e.topics), json(e.data), e.schema);
    return Number(r.changes) > 0;
  }

  queryEvents(f: { type?: string; contractId?: string; limit: number; sinceLedger?: number }) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.type) (where.push("type = ?"), args.push(f.type));
    if (f.contractId) (where.push("contract_id = ?"), args.push(f.contractId));
    if (f.sinceLedger) (where.push("ledger >= ?"), args.push(f.sinceLedger));
    const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ledger DESC, id DESC LIMIT ?`;
    args.push(f.limit);
    return (this.db.prepare(sql).all(...args) as any[]).map((r) => ({
      ...r,
      topics: JSON.parse(r.topics),
      data: JSON.parse(r.data),
    }));
  }

  eventStats() {
    return this.db
      .prepare("SELECT contract_id, type, schema, COUNT(*) AS n, MAX(ledger) AS last_ledger FROM events GROUP BY 1,2,3 ORDER BY 1,2,3")
      .all();
  }

  getJob(jobId: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | undefined;
  }

  /** Creates the job if absent (idempotent). Returns the stored row. */
  ensureJob(jobId: string, contractId: string, source: string): JobRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs(job_id, contract_id, status, attempts, source, created_at, updated_at)
         VALUES(?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(jobId, contractId, source, now, now);
    return this.getJob(jobId)!;
  }

  updateJob(jobId: string, patch: Partial<Pick<JobRow, "status" | "tx_hash" | "moved" | "last_error">> & { incAttempts?: boolean }) {
    const cur = this.getJob(jobId);
    if (!cur) return;
    this.db
      .prepare(`UPDATE jobs SET status = ?, tx_hash = ?, moved = ?, last_error = ?, attempts = ?, updated_at = ? WHERE job_id = ?`)
      .run(
        patch.status ?? cur.status,
        patch.tx_hash !== undefined ? patch.tx_hash : cur.tx_hash,
        patch.moved !== undefined ? patch.moved : cur.moved,
        patch.last_error !== undefined ? patch.last_error : cur.last_error,
        cur.attempts + (patch.incAttempts ? 1 : 0),
        new Date().toISOString(),
        jobId,
      );
  }

  unfinishedJobs(): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE status IN ('pending','submitted') ORDER BY created_at").all() as unknown as JobRow[];
  }

  listJobs(limit: number): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as JobRow[];
  }

  claimIdempotencyKey(key: string, jobId: string): { jobId: string; created: boolean } {
    const now = new Date().toISOString();
    const r = this.db.prepare("INSERT OR IGNORE INTO idempotency_keys(key, job_id, created_at) VALUES(?, ?, ?)").run(key, jobId, now);
    if (Number(r.changes) > 0) return { jobId, created: true };
    const row = this.db.prepare("SELECT job_id FROM idempotency_keys WHERE key = ?").get(key) as { job_id: string };
    return { jobId: row.job_id, created: false };
  }

  recordLifecycle(e: {
    kind: string;
    contractId: string;
    wasmHash?: string;
    previousId?: string;
    previousHash?: string;
    onchainVersion?: number;
    note?: string;
  }) {
    this.db
      .prepare(
        `INSERT INTO lifecycle(at, kind, contract_id, wasm_hash, previous_id, previous_hash, onchain_version, note)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        e.kind,
        e.contractId,
        e.wasmHash ?? null,
        e.previousId ?? null,
        e.previousHash ?? null,
        e.onchainVersion ?? null,
        e.note ?? null,
      );
  }

  lifecycle() {
    return this.db.prepare("SELECT * FROM lifecycle ORDER BY seq DESC LIMIT 50").all();
  }
}

/** JSON with bigint support (Soroban i128/u64 decode to bigint). */
export function json(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString("hex") : x,
  );
}
