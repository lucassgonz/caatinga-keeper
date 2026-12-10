import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, defaultRpcUrl } from "./config.ts";
import { configureLogger, createLogger } from "./logger.ts";
import { ArtifactResolver } from "./artifacts.ts";
import { Store } from "./db.ts";
import { SorobanGateway } from "./soroban.ts";
import { loadKeeperKeypair } from "./signer.ts";
import { Indexer } from "./indexer.ts";
import { Keeper } from "./keeper.ts";
import { LifecycleMonitor } from "./lifecycle.ts";
import { startApi } from "./api.ts";

const cfg = loadConfig();
configureLogger({ pretty: cfg.logPretty });
const log = createLogger("keeper-svc");

/** RPC URL: RPC_URL env override > caatinga.config.ts network entry > built-in default. */
async function resolveRpcUrl(): Promise<string> {
  if (cfg.rpcUrl) return cfg.rpcUrl;
  const configPath = resolve("caatinga.config.ts");
  if (existsSync(configPath)) {
    try {
      const mod = await import(pathToFileURL(configPath).href);
      const url = mod.default?.networks?.[cfg.network]?.rpcUrl;
      if (url) return url;
    } catch (e) {
      log.warn("could not read caatinga.config.ts; using default RPC", { error: (e as Error).message });
    }
  }
  return defaultRpcUrl(cfg.network);
}

async function main() {
  const startedAt = new Date().toISOString();
  const resolver = new ArtifactResolver({
    path: cfg.artifactsPath,
    network: cfg.network,
    contractName: cfg.contractName,
    pollMs: cfg.artifactPollMs,
    log: log.child("artifacts"),
  });
  const store = new Store(cfg.dbPath);
  const signer = await loadKeeperKeypair(cfg.keeperIdentity, log.child("signer"));
  const rpcUrl = await resolveRpcUrl();
  const gw = new SorobanGateway({ rpcUrl, passphrase: cfg.networkPassphrase, log: log.child("rpc"), readSource: signer.publicKey() });

  // Subscribers must exist before the first artifact load so they see "initial".
  const lifecycle = new LifecycleMonitor({ gw, store, resolver, log: log.child("lifecycle") });
  const indexer = new Indexer({
    gw,
    store,
    resolver,
    log: log.child("indexer"),
    intervalMs: cfg.indexerIntervalMs,
    startLedgerBack: cfg.indexerStartLedgerBack,
  });
  const keeper = new Keeper({
    gw,
    store,
    resolver,
    signer,
    log: log.child("keeper"),
    intervalMs: cfg.keeperIntervalMs,
    thresholdBps: cfg.rebalanceThresholdBps,
  });

  const rec = resolver.start();
  log.info("resolved contract from Caatinga artifacts", {
    contract: rec.name,
    network: rec.network,
    contractId: rec.contractId,
    wasmHash: rec.wasmHash.slice(0, 12),
    rpcUrl,
  });

  const ac = new AbortController();
  const api = startApi({ resolver, store, indexer, keeper, lifecycle, gw, log: log.child("api"), startedAt }, cfg.port);
  void indexer.run(ac.signal);
  void keeper.run(ac.signal);
  void lifecycle.run(ac.signal);

  const shutdown = (sig: string) => {
    log.info(`received ${sig}, shutting down gracefully`);
    ac.abort();
    resolver.stop();
    api.close(() => {
      store.db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (e) => log.error("unhandled rejection", { error: (e as Error)?.message ?? String(e) }));
}

main().catch((e) => {
  log.error("fatal startup error", { error: (e as Error).message });
  process.exit(1);
});
