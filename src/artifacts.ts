import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, watchFile, unwatchFile } from "node:fs";
import type { Logger } from "./logger.ts";

/**
 * Resolves contract IDs from Caatinga's versioned deployment artifacts
 * (caatinga.artifacts.json). Nothing in this service hardcodes a contract ID.
 *
 * - Hot-reloads while the service runs (polling watcher: survives atomic
 *   rename-on-write and works the same on Windows/macOS/Linux).
 * - Validates every load; a corrupt/partial file never replaces the last
 *   known-good record (the service keeps running on the previous one).
 * - Classifies every change: in-place upgrade (same ID, new wasm hash),
 *   redeploy (new ID) or rollback (ID that was in history).
 */

export interface HistoryEntry {
  contractId: string;
  wasmHash?: string;
  upgradeType?: string;
  reason?: string;
  at?: string;
}

export interface ContractRecord {
  name: string;
  network: string;
  contractId: string;
  wasmHash: string;
  deployedAt?: string;
  upgradeStrategy?: string;
  history: HistoryEntry[];
  artifactSchemaVersion: number;
  caatingaVersion?: string;
}

export type ChangeKind = "initial" | "in-place-upgrade" | "redeploy" | "rollback";

export interface ArtifactChange {
  kind: ChangeKind;
  previous?: ContractRecord;
  current: ContractRecord;
  generation: number;
}

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const WASM_HASH_RE = /^[0-9a-f]{64}$/;

export class ArtifactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactValidationError";
  }
}

/** Pure parser, exported for tests. */
export function parseArtifacts(raw: string, network: string, contractName: string): ContractRecord {
  let doc: any;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    throw new ArtifactValidationError(`artifacts file is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof doc !== "object" || doc === null) throw new ArtifactValidationError("artifacts root must be an object");
  const schema = Number(doc.version ?? 1);
  if (schema !== 2) {
    throw new ArtifactValidationError(`unsupported artifacts schema version ${schema} (expected 2; run \`npx ctg migrate artifacts\`)`);
  }
  const net = doc.networks?.[network];
  if (!net) throw new ArtifactValidationError(`network "${network}" not found in artifacts`);
  const c = net.contracts?.[contractName];
  if (!c) throw new ArtifactValidationError(`contract "${contractName}" not deployed on "${network}" (run \`npx ctg deploy ${contractName}\`)`);
  if (typeof c.contractId !== "string" || !CONTRACT_ID_RE.test(c.contractId)) {
    throw new ArtifactValidationError(`invalid contractId for "${contractName}": ${c.contractId}`);
  }
  if (typeof c.wasmHash !== "string" || !WASM_HASH_RE.test(c.wasmHash)) {
    throw new ArtifactValidationError(`invalid wasmHash for "${contractName}": ${c.wasmHash}`);
  }
  const rawHistory: any[] = Array.isArray(c.history) ? c.history : [];
  const history: HistoryEntry[] = rawHistory
    .filter((h) => h && typeof h.contractId === "string" && CONTRACT_ID_RE.test(h.contractId))
    .map((h) => ({
      contractId: h.contractId,
      wasmHash: h.wasmHash,
      upgradeType: h.upgradeType,
      reason: h.reason,
      at: h.supersededAt ?? h.deployedAt ?? h.timestamp ?? h.at,
    }));
  return {
    name: contractName,
    network,
    contractId: c.contractId,
    wasmHash: c.wasmHash,
    deployedAt: c.deployedAt,
    upgradeStrategy: c.upgradeStrategy,
    history,
    artifactSchemaVersion: schema,
    caatingaVersion: c.metadata?.caatingaVersion,
  };
}

export function classifyChange(prev: ContractRecord | undefined, next: ContractRecord): ChangeKind | null {
  if (!prev) return "initial";
  if (prev.contractId !== next.contractId) {
    const wasKnown = prev.history.some((h) => h.contractId === next.contractId);
    return wasKnown ? "rollback" : "redeploy";
  }
  if (prev.wasmHash !== next.wasmHash) return "in-place-upgrade";
  return null; // metadata-only change
}

export class ArtifactResolver extends EventEmitter {
  private record?: ContractRecord;
  private contentHash = "";
  private generationValue = 0;
  private lastError?: string;
  private lastLoadedAt?: string;
  private readonly seenIds = new Set<string>();
  private readonly path: string;
  private readonly network: string;
  private readonly contractName: string;
  private readonly pollMs: number;
  private readonly log: Logger;

  constructor(opts: { path: string; network: string; contractName: string; pollMs: number; log: Logger }) {
    super();
    this.path = opts.path;
    this.network = opts.network;
    this.contractName = opts.contractName;
    this.pollMs = opts.pollMs;
    this.log = opts.log;
  }

  /** Initial load is fail-fast: the service must not start without a valid artifact. */
  start(): ContractRecord {
    if (!existsSync(this.path)) throw new ArtifactValidationError(`artifacts file not found: ${this.path}`);
    const ok = this.reload();
    if (!ok || !this.record) throw new ArtifactValidationError(this.lastError ?? "could not load artifacts");
    watchFile(this.path, { interval: this.pollMs, persistent: false }, () => this.reload());
    return this.record;
  }

  stop(): void {
    unwatchFile(this.path);
  }

  /** Returns true when the in-memory record is valid after the call. */
  reload(): boolean {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (e) {
      return this.fail(`cannot read artifacts: ${(e as Error).message}`);
    }
    const hash = createHash("sha256").update(raw).digest("hex");
    if (hash === this.contentHash) return true;
    let next: ContractRecord;
    try {
      next = parseArtifacts(raw, this.network, this.contractName);
    } catch (e) {
      return this.fail((e as Error).message);
    }
    this.contentHash = hash;
    this.lastError = undefined;
    this.lastLoadedAt = new Date().toISOString();
    const prev = this.record;
    const kind = classifyChange(prev, next);
    this.record = next;
    this.seenIds.add(next.contractId);
    for (const h of next.history) this.seenIds.add(h.contractId);
    if (kind) {
      this.generationValue++;
      const change: ArtifactChange = { kind, previous: prev, current: next, generation: this.generationValue };
      this.log.info(`artifact ${kind}`, {
        contract: next.name,
        contractId: next.contractId,
        wasmHash: next.wasmHash.slice(0, 12),
        ...(prev && prev.contractId !== next.contractId ? { previousId: prev.contractId } : {}),
        ...(prev && prev.wasmHash !== next.wasmHash ? { previousHash: prev.wasmHash.slice(0, 12) } : {}),
        generation: this.generationValue,
      });
      this.emit("change", change);
    }
    return true;
  }

  private fail(message: string): boolean {
    if (message !== this.lastError) {
      this.log.error("artifact load failed; keeping last known-good record", {
        error: message,
        usingContractId: this.record?.contractId ?? null,
      });
    }
    this.lastError = message;
    this.emit("invalid", message);
    return Boolean(this.record);
  }

  current(): ContractRecord {
    if (!this.record) throw new Error("ArtifactResolver not started");
    return this.record;
  }

  /** Every contract ID this service has seen for the contract (current first). */
  knownContractIds(): string[] {
    const cur = this.record?.contractId;
    return [...(cur ? [cur] : []), ...[...this.seenIds].filter((id) => id !== cur)];
  }

  status() {
    return {
      path: this.path,
      network: this.network,
      contract: this.contractName,
      generation: this.generationValue,
      lastLoadedAt: this.lastLoadedAt,
      healthy: !this.lastError,
      lastError: this.lastError ?? null,
    };
  }
}
