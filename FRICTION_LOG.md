# Caatinga friction log

Notes taken while building this project with **Caatinga CLI 3.14.2** on **Windows 11** with
Stellar CLI 30.0.1, Rust 1.100.1 and Node 26. Every entry happened during this build. Severity:
🔴 blocked or cost real time · 🟡 confusing or needed a workaround · 🟢 worked well.

## Setup

| # | Sev | What happened | Workaround / suggestion |
|---|-----|---------------|-------------------------|
| 1 | 🟡 | The requirements page doesn't mention Windows at all, so I didn't know whether to use WSL. Native Windows ended up working fine (`ctg init/build/deploy/upgrade` all OK) once MSVC Build Tools were installed. | Add a Windows section: Rust MSVC toolchain + VS Build Tools, `winget install Stellar.StellarCLI`. |
| 2 | 🟡 | `winget` installs Stellar CLI **30.0.1**, but Caatinga is tested against **28.0.0**. Every command prints `Warning: Stellar CLI 30.0.1 is newer than the last-tested 28.0.0`, **three times** per `ctg upgrade`. On stderr, PowerShell turns it into red `NativeCommandError` blocks that look like failures. | Print the warning once per process, and/or add a `CAATINGA_ALLOW_CLI_VERSION=30` opt-out. |
| 3 | 🔴 | The `ctg init --minimal` scaffold writes npm scripts like `ctg deploy app --source ${CAATINGA_SOURCE:-alice}`. That's POSIX shell syntax. On Windows npm runs scripts with `cmd.exe`, so the literal string `${CAATINGA_SOURCE:-alice}` gets passed as the identity (verified with a minimal `package.json`). | Have the CLI read `CAATINGA_SOURCE` itself (it already does for `ctg read`) and drop the shell expansion from templates. |
| 4 | 🟡 | `ctg` checks for updates on every run, which adds noise to CI logs and demo recordings. | Found `CAATINGA_SKIP_UPDATE_CHECK=true` in the docs. Worth putting in the CI guide. |

## Artifacts & lifecycle

| # | Sev | What happened | Workaround / suggestion |
|---|-----|---------------|-------------------------|
| 5 | 🟢 | `caatinga.artifacts.json` is a great integration point for a backend: one file, keyed by network, committed to git, with `contractId`, `wasmHash`, `resolvedDeployArgs` and build metadata (`rustcVersion`, `caatingaVersion`, `checksum`). Our resolver needs nothing else. | — |
| 6 | 🟡 | The `history[]` entry schema isn't documented. I had to run a real upgrade to find the fields (`contractId`, `wasmHash`, `deployedAt`, `supersededAt`, `reason`, `upgradeType`, `metadata`). A backend that wants to verify history has to reverse-engineer it. | Publish a JSON Schema for artifacts v2 (and a `$schema` key in the file). |
| 7 | 🟡 | After an in-place upgrade, the top-level `deployedAt` changes to the **upgrade time**, while the contract ID (and so the original deployment) stays the same. "deployedAt" ends up meaning "current wasm installed at". | Rename it, or add `upgradedAt` and keep `deployedAt` as the instance creation time. |
| 8 | 🟡 | `ctg upgrade` always builds from the contract's source dir, with no way to pass cargo features or a prebuilt wasm path. I keep v1/v2 behind a cargo feature, so the demo has to rewrite `default = [...]` in `Cargo.toml` before upgrading. | Add `--features` or `--wasm <path>` to `ctg upgrade` / `ctg build`. |
| 9 | 🟡 | In-place upgrade depends on a convention: the contract must expose `upgrade(new_wasm_hash: BytesN<32>)`, gated by an admin. It's mentioned in the upgrades page, but nothing checks it before the wasm upload. | Have `ctg doctor` / `ctg inspect` check the contract spec for a compatible `upgrade` function before upload. |
| 10 | 🟡 | Per the docs, `deploy --if-changed` redeploys with a new ID **without writing a history entry**. A consumer like our indexer would then lose track of the old contract ID. | Always append history when the ID changes, whatever flag caused it. |
| 11 | 🟢 | `deployArgs` in `caatinga.config.ts` works with Soroban **constructors** (`__constructor(admin, keeper, target_bps)`). Because the config is TypeScript, addresses can come from `process.env`. Nice. | — |
| 12 | 🟢 | `ctg deploy --upgrade` (redeploy strategy) records the old ID in `history` with `upgradeType: "new-contract"`, which made redeploys detectable without any extra state. | — |

## Client / backend integration

| # | Sev | What happened | Workaround / suggestion |
|---|-----|---------------|-------------------------|
| 13 | 🟡 | `@caatinga/client` is documented as browser-first: signing needs a wallet adapter, and there's no documented **server-side signer** for Node backends, keepers or bots. | We read the artifacts file directly and sign with `@stellar/stellar-sdk`. A `keypairSigner()` adapter that reads from the Stellar CLI identity store would be welcome. |
| 14 | 🟡 | There's no file-watch API or "artifact changed" event, so every long-running consumer has to write its own hot-reload and validation (partial writes, schema version, ID format). | Ship a small `watchArtifacts(network, contract, cb)` helper in `@caatinga/core` with validation and change classification (in-place / redeploy / rollback). |
| 15 | 🟢 | Upgrade-in-place really is in place: same contract ID, storage kept (counters and balances survived v1 → v2), and the new wasm hash showed up on-chain within one ledger of `ctg upgrade` returning. | — |

## Time spent

About 15 minutes of Caatinga-specific friction in total (#3 and #6 cost the most). The whole deploy → upgrade → redeploy
loop took under 2 minutes once set up.
