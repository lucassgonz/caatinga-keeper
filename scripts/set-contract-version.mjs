// Switches the vault source between v1 and v2 by toggling the cargo default
// feature. Usage: node scripts/set-contract-version.mjs 2
import { readFileSync, writeFileSync } from "node:fs";

const v = process.argv[2];
if (v !== "1" && v !== "2") {
  console.error("usage: set-contract-version.mjs <1|2>");
  process.exit(1);
}
const path = new URL("../contracts/vault/Cargo.toml", import.meta.url);
const src = readFileSync(path, "utf8");
const next = src.replace(/^default = \[.*\]$/m, v === "2" ? 'default = ["v2"]' : "default = []");
if (next === src && !src.includes(v === "2" ? 'default = ["v2"]' : "default = []")) {
  console.error("could not find `default = [...]` in Cargo.toml");
  process.exit(1);
}
writeFileSync(path, next);
console.log(`vault source set to v${v}`);
