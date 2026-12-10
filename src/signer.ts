import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import type { Logger } from "./logger.ts";

const run = promisify(execFile);

/**
 * Loads the keeper signing key WITHOUT it ever touching the repository.
 *
 * Order of precedence:
 *  1. KEEPER_SECRET env var (injected by a secret manager / CI / container runtime).
 *  2. The Stellar CLI identity store, the same store Caatinga uses for `--source`:
 *     `stellar keys secret <KEEPER_IDENTITY>` (lives in ~/.config/stellar, outside the repo).
 *
 * The secret is held only in memory as a Keypair and is never logged.
 */
export async function loadKeeperKeypair(identity: string, log: Logger): Promise<Keypair> {
  const fromEnv = process.env.KEEPER_SECRET;
  if (fromEnv) {
    delete process.env.KEEPER_SECRET; // don't leak into child processes
    const kp = Keypair.fromSecret(fromEnv.trim());
    log.info("keeper key loaded from KEEPER_SECRET env", { address: kp.publicKey() });
    return kp;
  }
  try {
    const { stdout } = await run("stellar", ["keys", "secret", identity], { windowsHide: true, timeout: 15_000 });
    const kp = Keypair.fromSecret(stdout.trim());
    log.info("keeper key loaded from Stellar CLI identity store", { identity, address: kp.publicKey() });
    return kp;
  } catch (e) {
    throw new Error(
      `Could not load keeper key. Set KEEPER_SECRET or create the identity with ` +
        `\`stellar keys generate ${identity} --network testnet --fund\`. (${(e as Error).message.split("\n")[0]})`,
    );
  }
}
