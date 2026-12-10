import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactResolver, classifyChange, parseArtifacts, type ArtifactChange } from "../src/artifacts.ts";
import { createLogger, setLogLevel } from "../src/logger.ts";

setLogLevel("error");
const ID_A = "CDGAVFB5ZU33TADGBY7VNEOMOPUMX2DIS6U3BW534WU5DXHADVJ7A6PW";
const ID_B = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
const H1 = "6ca6a40c354fa8c2fea1034c98cae24f0301f73cc0aa89caea0cdea76b076c04";
const H2 = "a".repeat(64);

const doc = (contractId: string, wasmHash: string, history: object[] = []) =>
  JSON.stringify({
    project: "p",
    version: 2,
    networks: { testnet: { contracts: { vault: { contractId, wasmHash, history } }, dependencyGraph: {} } },
  });

test("parses a valid Caatinga v2 artifact", () => {
  const r = parseArtifacts(doc(ID_A, H1), "testnet", "vault");
  assert.equal(r.contractId, ID_A);
  assert.equal(r.wasmHash, H1);
});

test("rejects malformed artifacts with actionable messages", () => {
  assert.throws(() => parseArtifacts("{ not json", "testnet", "vault"), /not valid JSON/);
  assert.throws(() => parseArtifacts(doc("CBAD", H1), "testnet", "vault"), /invalid contractId/);
  assert.throws(() => parseArtifacts(doc(ID_A, "zz"), "testnet", "vault"), /invalid wasmHash/);
  assert.throws(() => parseArtifacts(doc(ID_A, H1), "mainnet", "vault"), /network "mainnet" not found/);
  assert.throws(() => parseArtifacts(doc(ID_A, H1), "testnet", "token"), /not deployed/);
  assert.throws(() => parseArtifacts(JSON.stringify({ version: 1, networks: {} }), "testnet", "vault"), /schema version 1/);
});

test("classifies lifecycle changes", () => {
  const a1 = parseArtifacts(doc(ID_A, H1), "testnet", "vault");
  const a2 = parseArtifacts(doc(ID_A, H2), "testnet", "vault");
  const b = parseArtifacts(doc(ID_B, H2, [{ contractId: ID_A, upgradeType: "new-contract" }]), "testnet", "vault");
  const back = parseArtifacts(doc(ID_A, H1), "testnet", "vault");
  assert.equal(classifyChange(undefined, a1), "initial");
  assert.equal(classifyChange(a1, a2), "in-place-upgrade");
  assert.equal(classifyChange(a2, b), "redeploy");
  assert.equal(classifyChange(b, back), "rollback");
  assert.equal(classifyChange(a1, a1), null);
});

test("resolver hot-reloads and keeps last known-good on corrupt writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctg-"));
  const file = join(dir, "caatinga.artifacts.json");
  writeFileSync(file, doc(ID_A, H1));
  const r = new ArtifactResolver({ path: file, network: "testnet", contractName: "vault", pollMs: 50, log: createLogger("t") });
  const changes: ArtifactChange[] = [];
  r.on("change", (c) => changes.push(c));
  r.start();

  writeFileSync(file, '{"version": 2, "networks": {'); // partial write
  r.reload();
  assert.equal(r.current().contractId, ID_A, "still serving the previous record");
  assert.equal(r.status().healthy, false);

  // atomic rename-on-write (how tools usually save)
  writeFileSync(file + ".tmp", doc(ID_A, H2));
  renameSync(file + ".tmp", file);
  r.reload();
  assert.equal(r.current().wasmHash, H2);
  assert.equal(r.status().healthy, true);

  writeFileSync(file, doc(ID_B, H2, [{ contractId: ID_A }]));
  r.reload();
  r.stop();
  assert.deepEqual(changes.map((c) => c.kind), ["initial", "in-place-upgrade", "redeploy"]);
  assert.deepEqual(r.knownContractIds(), [ID_B, ID_A]);
});
