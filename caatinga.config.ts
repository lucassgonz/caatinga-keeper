import { defineConfig } from "@caatinga/core";

// Public addresses only (never secrets). Override per environment with
// VAULT_ADMIN / VAULT_KEEPER; defaults are the demo testnet identities
// created with `stellar keys generate deployer|keeper --network testnet --fund`.
const admin = process.env.VAULT_ADMIN ?? "GDCAY7XLC5NUKIN5UH54NZ7TW5CKULWDOYNGVBAVG7BPMZ3BXXRXVVON";
const keeper = process.env.VAULT_KEEPER ?? "GD3MOJSNP6JZCZCXTVWQF4SYNB2ZYV7VJDE6ZZ2LIU5RSJQRR56OMFTB";

export default defineConfig({
  project: "caatinga-keeper",
  defaultNetwork: "testnet",
  contracts: {
    vault: {
      path: "./contracts/vault",
      wasm: "./contracts/vault/target/wasm32v1-none/release/vault.wasm",
      deployArgs: {
        admin,
        keeper,
        target_bps: 6000
      }
    }
  },
  networks: {
    testnet: {
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015"
    },
    mainnet: {
      rpcUrl: "https://mainnet.sorobanrpc.com",
      networkPassphrase: "Public Global Stellar Network ; September 2015"
    }
  }
});
