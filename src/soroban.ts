import {
  rpc,
  Account,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  scValToNative,
  xdr,
  type Keypair,
} from "@stellar/stellar-sdk";
import type { Logger } from "./logger.ts";
import { CircuitBreaker, PermanentError, withRetry } from "./retry.ts";

/** Mirrors `Error` in contracts/vault/src/lib.rs. */
export const VAULT_ERRORS: Record<number, string> = {
  1: "InvalidAmount",
  2: "InvalidTarget",
  3: "InsufficientBalance",
  4: "InsufficientLiquidity",
  5: "JobAlreadyProcessed",
  6: "NothingToRebalance",
};

export class ContractError extends PermanentError {
  readonly contractCode: number;
  constructor(code: number, detail: string) {
    super(VAULT_ERRORS[code] ?? `ContractError#${code}`, `contract error #${code} (${VAULT_ERRORS[code] ?? "unknown"}): ${detail.slice(0, 160)}`);
    this.contractCode = code;
  }
}

/** The tx was submitted but its outcome is unknown (RPC never confirmed). */
export class OutcomeUnknownError extends Error {
  readonly hash: string;
  constructor(hash: string) {
    super(`transaction ${hash} outcome unknown after polling`);
    this.hash = hash;
    this.name = "OutcomeUnknownError";
  }
}

function asContractError(err: unknown): ContractError | null {
  const msg = typeof err === "string" ? err : ((err as Error)?.message ?? JSON.stringify(err));
  const m = /Error\(Contract, #(\d+)\)/.exec(msg);
  return m ? new ContractError(Number(m[1]), msg) : null;
}

export interface InvokeResult {
  hash: string;
  ledger: number;
  returnValue: unknown;
}

export class SorobanGateway {
  readonly server: rpc.Server;
  readonly breaker: CircuitBreaker;
  readonly rpcUrl: string;
  private readonly passphrase: string;
  private readonly log: Logger;
  private readonly readSource: string;

  constructor(opts: { rpcUrl: string; passphrase: string; log: Logger; readSource: string }) {
    this.rpcUrl = opts.rpcUrl;
    this.server = new rpc.Server(opts.rpcUrl, { allowHttp: opts.rpcUrl.startsWith("http://") });
    this.passphrase = opts.passphrase;
    this.log = opts.log;
    this.readSource = opts.readSource;
    this.breaker = new CircuitBreaker("soroban-rpc", { threshold: 4, cooldownMs: 10_000, log: opts.log });
  }

  /** Every RPC call goes through retry(backoff+jitter) -> circuit breaker. */
  private call<T>(label: string, fn: () => Promise<T>, retries = 4): Promise<T> {
    return withRetry(() => this.breaker.exec(fn), { label, log: this.log, retries });
  }

  latestLedger(): Promise<number> {
    return this.call("getLatestLedger", async () => (await this.server.getLatestLedger()).sequence);
  }

  /** On-chain wasm hash of a contract instance (verifies artifacts against the chain). */
  wasmHash(contractId: string): Promise<string> {
    return this.call("getContractInstance", async () => {
      const inst = await this.server.getContractInstance(contractId);
      const exe = inst.executable;
      if (exe.type !== "contractExecutableWasm") throw new PermanentError("NOT_WASM", `${contractId} is not a wasm contract`);
      return exe.wasmHash.toXdr("hex"); // opaque[32] => raw 32 bytes => 64 hex chars
    });
  }

  /** Read-only call via simulation; no signature, no fee. */
  read<T = unknown>(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<T> {
    return this.call(`read ${method}`, async () => {
      const tx = new TransactionBuilder(new Account(this.readSource, "0"), {
        fee: BASE_FEE,
        networkPassphrase: this.passphrase,
      })
        .addOperation(new Contract(contractId).call(method, ...args))
        .setTimeout(30)
        .build();
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        throw asContractError(sim.error) ?? new PermanentError("SIMULATION_FAILED", sim.error);
      }
      const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
      return (retval ? scValToNative(retval) : undefined) as T;
    });
  }

  /**
   * Signed invocation: build -> simulate/prepare -> sign -> send -> poll.
   * Safe to retry ONLY for idempotent contract calls (the vault rejects a
   * repeated job_id on-chain), which is how the keeper uses it.
   */
  invoke(contractId: string, method: string, args: xdr.ScVal[], signer: Keypair): Promise<InvokeResult> {
    return this.call(
      `invoke ${method}`,
      async () => {
        const account = await this.server.getAccount(signer.publicKey());
        const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
          .addOperation(new Contract(contractId).call(method, ...args))
          .setTimeout(60)
          .build();
        let prepared;
        try {
          prepared = await this.server.prepareTransaction(tx);
        } catch (e) {
          throw asContractError(e) ?? e;
        }
        prepared.sign(signer);
        const sent = await this.server.sendTransaction(prepared);
        if (sent.status === "TRY_AGAIN_LATER") throw new Error("TRY_AGAIN_LATER from RPC");
        if (sent.status === "ERROR") {
          const detail = sent.errorResult?.result.type ?? "unknown";
          if (/txBadSeq/i.test(detail)) throw new Error(`transient: ${detail}`);
          throw new PermanentError("TX_REJECTED", `transaction rejected: ${detail}`);
        }
        const res = await this.server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1_000 });
        if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          return {
            hash: sent.hash,
            ledger: res.ledger,
            returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
          };
        }
        if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
          throw asContractError(JSON.stringify(res.resultXdr?.toXDR("base64"))) ??
            new PermanentError("TX_FAILED", `transaction ${sent.hash} failed on-chain`);
        }
        throw new OutcomeUnknownError(sent.hash);
      },
      3,
    );
  }

  getEvents(req: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> {
    return this.call("getEvents", () => this.server.getEvents(req));
  }
}
