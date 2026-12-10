# Key management

**No secret is committed to this repository, and the service never logs one.**

## Identities

| Identity   | Role                                   | Used by                                   |
|------------|----------------------------------------|-------------------------------------------|
| `deployer` | Contract admin: deploy, `ctg upgrade`  | Caatinga CLI (`--source deployer`)        |
| `keeper`   | Bot signer: may only call `rebalance`  | The backend service                       |

The two roles are separate on purpose. The contract stores `admin` and `keeper` independently
(`__constructor(admin, keeper, target_bps)`), so a leaked keeper key **cannot upgrade the contract
or change the target**. It can only trigger rebalances, which are idempotent and bounded by the
vault's own math.

Only **public** addresses appear in the repo (`caatinga.config.ts` deploy args, which you can override
with `VAULT_ADMIN` / `VAULT_KEEPER`).

## Where secrets live

1. **Local development: Stellar CLI identity store.** Caatinga refuses raw `S...` secrets on the
   command line and signs through Stellar CLI aliases. The service does the same. At startup it runs
   `stellar keys secret $KEEPER_IDENTITY` and keeps the key **in memory only** as a `Keypair`.
   The store is `~/.config/stellar` (or `STELLAR_CONFIG_HOME`), which is outside the repo.
   ```powershell
   stellar keys generate deployer --network testnet --fund
   stellar keys generate keeper   --network testnet --fund
   ```
2. **Containers/CI: `KEEPER_SECRET` injected at runtime** from your secret manager (GitHub Actions
   secrets, AWS Secrets Manager, Vault, Doppler...). The service reads it once and then **deletes it
   from `process.env`**, so it doesn't leak into child processes or crash dumps.
3. **Caatinga in CI.** `ctg identity export` produces an *unencrypted* base64 tarball of the whole
   Stellar config. If you use it, store it only as an encrypted CI secret
   (e.g. `CAATINGA_CI_STELLAR_CONFIG_B64`), restore it in the job with `ctg identity import`, and
   scope it to the `deployer` identity only. `stellar-config.b64` is git-ignored.

## Guard rails in the code

- `src/logger.ts` redacts any log field whose name matches `secret|seed|private|password|token`.
- `.gitignore` blocks `.env*` (except `.env.example`), `*.secret`, `stellar-config.b64`, `identity/`.
- Mainnet needs an explicit `NETWORK=mainnet`, and Caatinga itself asks for confirmation on mainnet
  deploys unless `-y` is given.
- Recommended for production: an HSM or KMS signer (swap `src/signer.ts`), a low-balance keeper
  account topped up by a separate treasury, and alerting on `/health` changes.

## Reporting

Please report vulnerabilities privately through GitHub Security Advisories on this repository.
