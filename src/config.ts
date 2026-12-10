import { resolve } from "node:path";

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}: ${raw}`);
  return n;
}

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export interface Config {
  network: string;
  contractName: string;
  artifactsPath: string;
  rpcUrl: string | undefined; // optional override (e.g. chaos proxy); default comes from artifacts/config
  networkPassphrase: string;
  dbPath: string;
  port: number;
  keeperIdentity: string;
  keeperIntervalMs: number;
  indexerIntervalMs: number;
  artifactPollMs: number;
  rebalanceThresholdBps: number;
  indexerStartLedgerBack: number;
  logPretty: boolean;
}

const PASSPHRASES: Record<string, string> = {
  testnet: "Test SDF Network ; September 2015",
  mainnet: "Public Global Stellar Network ; September 2015",
  futurenet: "Test SDF Future Network ; October 2022",
  local: "Standalone Network ; February 2017",
};

const DEFAULT_RPC: Record<string, string> = {
  testnet: "https://soroban-testnet.stellar.org",
  mainnet: "https://mainnet.sorobanrpc.com",
  futurenet: "https://rpc-futurenet.stellar.org",
  local: "http://localhost:8000/soroban/rpc",
};

export function loadConfig(): Config {
  const network = str("NETWORK", "testnet");
  return {
    network,
    contractName: str("CONTRACT_NAME", "vault"),
    artifactsPath: resolve(str("ARTIFACTS_PATH", "caatinga.artifacts.json")),
    rpcUrl: process.env.RPC_URL || undefined,
    networkPassphrase: str("NETWORK_PASSPHRASE", PASSPHRASES[network] ?? PASSPHRASES.testnet),
    dbPath: resolve(str("DB_PATH", "data/keeper.db")),
    port: num("PORT", 8787),
    keeperIdentity: str("KEEPER_IDENTITY", "keeper"),
    keeperIntervalMs: num("KEEPER_INTERVAL_MS", 15_000),
    indexerIntervalMs: num("INDEXER_INTERVAL_MS", 5_000),
    artifactPollMs: num("ARTIFACT_POLL_MS", 2_000),
    rebalanceThresholdBps: num("REBALANCE_THRESHOLD_BPS", 100),
    indexerStartLedgerBack: num("INDEXER_START_LEDGER_BACK", 2_000),
    logPretty: str("LOG_FORMAT", process.stdout.isTTY ? "pretty" : "json") === "pretty",
  };
}

export function defaultRpcUrl(network: string): string {
  return DEFAULT_RPC[network] ?? DEFAULT_RPC.testnet;
}
