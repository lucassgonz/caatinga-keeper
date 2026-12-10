/**
 * Demo traffic: deposits into the vault (resolved from Caatinga artifacts)
 * every few seconds so the keeper has drift to fix.
 *   node scripts/traffic.ts [count=5] [intervalSec=20]
 * Signs with the Stellar CLI identity TRAFFIC_IDENTITY (default: deployer).
 */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { parseArtifacts } from "../src/artifacts.ts";
import { loadConfig, defaultRpcUrl } from "../src/config.ts";
import { configureLogger, createLogger } from "../src/logger.ts";
import { loadKeeperKeypair } from "../src/signer.ts";
import { SorobanGateway } from "../src/soroban.ts";
import { sleep } from "../src/retry.ts";

const cfg = loadConfig();
configureLogger({ pretty: cfg.logPretty });
const log = createLogger("traffic");
const count = Number(process.argv[2] ?? 5);
const interval = Number(process.argv[3] ?? 20) * 1000;

delete process.env.KEEPER_SECRET;
const kp = await loadKeeperKeypair(process.env.TRAFFIC_IDENTITY ?? "deployer", log);
const gw = new SorobanGateway({
  rpcUrl: process.env.TRAFFIC_RPC_URL ?? defaultRpcUrl(cfg.network),
  passphrase: cfg.networkPassphrase,
  log,
  readSource: kp.publicKey(),
});

for (let i = 0; i < count; i++) {
  // Re-resolve on every iteration: survives a redeploy mid-run, too.
  const { contractId } = parseArtifacts(readFileSync(cfg.artifactsPath, "utf8"), cfg.network, cfg.contractName);
  const amount = BigInt(50_000 + Math.floor(Math.random() * 150_000));
  try {
    const r = await gw.invoke(
      contractId,
      "deposit",
      [new Address(kp.publicKey()).toScVal(), nativeToScVal(amount, { type: "i128" })],
      kp,
    );
    log.info("deposit confirmed", { contractId: contractId.slice(0, 8), amount: amount.toString(), tx: r.hash });
  } catch (e) {
    log.error("deposit failed", { error: (e as Error).message });
  }
  if (i < count - 1) await sleep(interval);
}
