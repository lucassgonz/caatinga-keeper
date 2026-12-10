# Caatinga Keeper

**A Soroban vault keeper and event indexer that never hardcodes a contract ID.** Every ID comes from
Caatinga's versioned deployment artifacts, and the service keeps running through in-place upgrades,
full redeploys, RPC outages and crashes.

> 🎬 **Demo video:** https://youtu.be/xgVyk-l46pc · 📦 **Repo:** https://github.com/lucassgonz/caatinga-keeper

```
 ctg deploy / ctg upgrade ──► caatinga.artifacts.json ──(hot reload)──► Caatinga Keeper service
                                     (versioned, in git)                  ├─ ArtifactResolver  (validates, classifies changes)
                                                                          ├─ LifecycleMonitor  (verifies wasm hash on-chain)
 Soroban testnet ◄──── rebalance(job_id) ─────────── Keeper  ◄────────────┤
                 ────── events ──────────────────► Indexer  ──► SQLite ──►├─ REST API + live dashboard  :8787
                                                                          └─ retry + circuit breaker on every RPC call
```

## What it does

| Piece | Description |
|---|---|
| **Vault contract** (`contracts/vault`, Rust/Soroban) | Users `deposit`/`withdraw`. A keeper calls `rebalance(job_id)` to keep `deployed / total` on `target_bps`. Each `job_id` is accepted **once** (on-chain idempotency). Admin-gated `upgrade(new_wasm_hash)`. **v2** (cargo feature) adds a keeper fee, a `fee` field in the `rebalanced` event and a new `stats()` view, and stays storage-compatible. |
| **ArtifactResolver** (`src/artifacts.ts`) | Loads `caatinga.artifacts.json`, validates it (schema v2, ID/hash format), hot-reloads it, keeps the **last known-good** record if the file is corrupt or half-written, and classifies each change as `in-place-upgrade`, `redeploy` or `rollback`. |
| **LifecycleMonitor** (`src/lifecycle.ts`) | After every artifact change, waits until the **on-chain** wasm hash matches the artifact, reads `version()`, and records the change. Flags **drift** if the chain and artifacts disagree. |
| **Keeper** (`src/keeper.ts`) | Reads vault state and rebalances when drift goes above a threshold. Job IDs are **deterministic** (`sha256(contractId:rebalanceCount)`), so retries, restarts, the HTTP trigger and extra replicas can never apply the same rebalance twice. |
| **Indexer** (`src/indexer.ts`) | Indexes all vault events into SQLite, storing each event exactly once (insert keyed by event id, with the cursor committed in the same transaction). After a redeploy it watches **old and new IDs**. Stores v1 and v2 event shapes side by side (`rebalanced@v1`, `rebalanced@v2`). |
| **API + dashboard** (`src/api.ts`, `public/index.html`) | `GET /` live dashboard, `/health`, `/contracts`, `/vault/state`, `/events`, `/events/stats`, `/jobs`, and `POST /jobs/rebalance` (needs an `Idempotency-Key` header). |

## Quick start

**Prerequisites:** Node ≥ 22.18 (tested on 26), Rust ≥ 1.91.1 with `wasm32v1-none`, Stellar CLI ≥ 23
(tested 30.0.1). On Windows you also need Visual Studio C++ Build Tools.

```powershell
git clone https://github.com/lucassgonz/caatinga-keeper; cd caatinga-keeper
npm install
rustup target add wasm32v1-none

# 1. Testnet identities. Keys go to ~/.config/stellar, never the repo (see SECURITY.md)
stellar keys generate deployer --network testnet --fund
stellar keys generate keeper   --network testnet --fund
$env:VAULT_ADMIN  = stellar keys address deployer   # bash: export VAULT_ADMIN=$(stellar keys address deployer)
$env:VAULT_KEEPER = stellar keys address keeper

# 2. Build and deploy v1 with Caatinga (writes caatinga.artifacts.json)
npm run contract:v1
npx ctg build vault
npm run contract:deploy

# 3. Start the backend. It resolves the contract ID from the artifacts
npm start                       # dashboard: http://localhost:8787

# 4. In another terminal, generate deposits so the keeper has work
npm run traffic -- 10 15        # 10 deposits, one every 15 s
```

> The committed `caatinga.artifacts.json` points to the testnet vault deployed for the demo. To use
> your own, just run step 2. The service picks up the new ID, and no code changes.

## Demo: upgrade while the service is running

Keep `npm start` running, then in a second terminal:

```powershell
# A. In-place upgrade: same contract ID, new wasm hash
npm run contract:v2
npm run contract:upgrade        # = ctg upgrade vault --network testnet --source deployer -y
```
The service logs `artifact in-place-upgrade ...`, then `lifecycle change verified on-chain ... onchainVersion=2`.
The keeper keeps rebalancing on the same ID, and new events are indexed as `rebalanced@v2` (with `fee`).

```powershell
# B. Redeploy: brand-new contract ID, old one moves to history
npm run contract:redeploy       # = ctg deploy vault --upgrade ...
```
The service logs `artifact redeploy ... previousId=...` and `keeper switched to redeployed contract`.
The indexer now watches both IDs (`GET /contracts` → `knownContractIds`).

## Failure handling (and how to see it)

| Failure | Handling | Try it |
|---|---|---|
| RPC down / 5xx / 429 / timeouts | Exponential backoff with full jitter (`withRetry`). A **circuit breaker** opens after 4 consecutive failures and fails fast, then half-opens after 10 s. `/health` → **503 degraded**. | `npm run chaos` then `RPC_URL=http://localhost:8799 npm start` · `curl -X POST localhost:8799/__chaos/down` / `.../up` / `.../flaky?rate=0.5` |
| Crash after the tx landed but before it was recorded | On restart the keeper resumes `pending`/`submitted` jobs, checks `job_done(job_id)` on-chain and marks them **`deduplicated`**, so nothing is sent twice. | `FAULT_CRASH_AFTER_SUBMIT=1 npm start`, wait for the crash, then `npm start` |
| Duplicate execution (retry, second replica, HTTP double-click) | Deterministic `job_id` plus on-chain `JobAlreadyProcessed` (error #5), plus an in-process single-flight map. | Run two instances with different `PORT`/`DB_PATH` |
| Duplicate HTTP requests | `Idempotency-Key` table: a replay returns the original job (`idempotent-replay: true`). | `curl -X POST localhost:8787/jobs/rebalance -H "Idempotency-Key: abc12345"` (×2) |
| Tx outcome unknown (polling timed out) | Job stays `submitted` with its hash and is reconciled through `job_done` on the next run. | — |
| Corrupt / partial artifacts write | Validation fails, the **last known-good** record stays in use, `/health` shows it, and the service recovers automatically on the next valid write. | Put invalid JSON in `caatinga.artifacts.json` and save |
| Chain and artifacts disagree | `LifecycleMonitor` reports **drift** (upgraded outside Caatinga, or artifacts not pulled). | — |
| Indexer crash mid-page | Rows and cursor are committed in one SQLite transaction, and inserts are keyed by event id. | Kill the process at any point |
| RPC event retention expired | The cursor is reset to the retention window, with a warning. | — |
| Contract errors (`NothingToRebalance`, ...) | Mapped to typed `ContractError` codes and **not retried**. | — |

Unit tests: `npm test` (resolver, retry, breaker, idempotency) · `npm run test:contract` (v1 + v2) ·
`npm run typecheck`.

## Configuration

See [`.env.example`](.env.example). The RPC URL comes from `caatinga.config.ts`
(`networks.<NETWORK>.rpcUrl`) unless `RPC_URL` overrides it. **Key management:** [SECURITY.md](SECURITY.md).

## Repository map

```
contracts/vault/          Soroban contract (v1 default, v2 behind the `v2` cargo feature) + tests
caatinga.config.ts        Caatinga deployment config (contracts, constructor args, networks)
caatinga.artifacts.json   Caatinga versioned deployment artifacts (committed; source of truth for IDs)
src/                      Backend service (TypeScript, runs natively on Node; built-in node:sqlite)
scripts/                  traffic generator, chaos RPC proxy, v1/v2 switch
test/                     node:test unit tests
docs/EVIDENCE.md          Testnet transactions + logs proving upgrade continuity and failure handling
FRICTION_LOG.md           Caatinga friction log
```

## Deliverables checklist

- [x] At least one Soroban contract deployed with Caatinga: `vault` on testnet (`caatinga.artifacts.json`)
- [x] Contract IDs resolved from Caatinga artifacts, never hardcoded (`src/artifacts.ts`)
- [x] Backend keeps operating after a contract upgrade, both in-place and redeploy ([docs/EVIDENCE.md](docs/EVIDENCE.md))
- [x] Error handling, retries, circuit breaker and idempotency at the tx, job and HTTP levels
- [x] Secure key management documented ([SECURITY.md](SECURITY.md)), with no secrets committed
- [x] Runnable backend service (`npm start`)
- [x] Caatinga friction log ([FRICTION_LOG.md](FRICTION_LOG.md))

## License

MIT
