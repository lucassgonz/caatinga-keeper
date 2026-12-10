import type { ArtifactChange, ArtifactResolver } from "./artifacts.ts";
import type { Store } from "./db.ts";
import type { Logger } from "./logger.ts";
import type { SorobanGateway } from "./soroban.ts";
import { sleep } from "./retry.ts";

/**
 * Cross-checks Caatinga artifacts against the chain.
 * - On every artifact change: waits until the on-chain wasm hash matches the
 *   artifact (the RPC can lag a ledger or two behind `ctg upgrade`), reads
 *   `version()`, and records a lifecycle entry.
 * - Periodically: detects drift (chain upgraded outside Caatinga, or
 *   artifacts not committed/pulled) and reports it on /health.
 */
export class LifecycleMonitor {
  onchainHash?: string;
  onchainVersion?: number;
  drift = false;
  lastCheckedAt?: string;
  private readonly gw: SorobanGateway;
  private readonly store: Store;
  private readonly resolver: ArtifactResolver;
  private readonly log: Logger;

  constructor(opts: { gw: SorobanGateway; store: Store; resolver: ArtifactResolver; log: Logger }) {
    this.gw = opts.gw;
    this.store = opts.store;
    this.resolver = opts.resolver;
    this.log = opts.log;
    this.resolver.on("change", (c: ArtifactChange) => {
      this.onChange(c).catch((e) => this.log.error("lifecycle verification failed", { error: (e as Error).message }));
    });
  }

  private async onChange(c: ArtifactChange) {
    const { contractId, wasmHash } = c.current;
    let verified = false;
    for (let i = 0; i < 10 && !verified; i++) {
      await this.check().catch(() => {});
      verified = this.onchainHash === wasmHash;
      if (!verified) await sleep(2_000);
    }
    this.store.recordLifecycle({
      kind: c.kind,
      contractId,
      wasmHash,
      previousId: c.previous?.contractId,
      previousHash: c.previous?.wasmHash,
      onchainVersion: this.onchainVersion,
      note: verified ? "verified on-chain" : "on-chain hash not yet matching artifact",
    });
    this.log.info(verified ? "lifecycle change verified on-chain" : "lifecycle change NOT yet visible on-chain", {
      kind: c.kind,
      contractId,
      onchainVersion: this.onchainVersion,
    });
  }

  async check(): Promise<void> {
    const rec = this.resolver.current();
    const [hash, version] = await Promise.all([
      this.gw.wasmHash(rec.contractId),
      this.gw.read<number>(rec.contractId, "version"),
    ]);
    this.onchainHash = hash;
    this.onchainVersion = Number(version);
    this.lastCheckedAt = new Date().toISOString();
    const drift = hash !== rec.wasmHash;
    if (drift && !this.drift) {
      this.log.warn("ARTIFACT DRIFT: on-chain wasm differs from caatinga.artifacts.json", {
        artifact: rec.wasmHash.slice(0, 12),
        onchain: hash.slice(0, 12),
      });
    }
    this.drift = drift;
  }

  async run(signal: AbortSignal, everyMs = 30_000) {
    while (!signal.aborted) {
      await this.check().catch((e) => this.log.warn("lifecycle check failed", { error: (e as Error).message }));
      await sleep(everyMs);
    }
  }

  status() {
    return {
      onchainWasmHash: this.onchainHash,
      onchainVersion: this.onchainVersion,
      drift: this.drift,
      lastCheckedAt: this.lastCheckedAt,
    };
  }
}
