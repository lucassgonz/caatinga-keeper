import { test } from "node:test";
import assert from "node:assert/strict";
import { CircuitBreaker, CircuitOpenError, PermanentError, withRetry, isTransient } from "../src/retry.ts";
import { deriveJobId, driftBps } from "../src/keeper.ts";
import { Store } from "../src/db.ts";

const ID = "CDGAVFB5ZU33TADGBY7VNEOMOPUMX2DIS6U3BW534WU5DXHADVJ7A6PW";

test("retry recovers from transient errors", async () => {
  let calls = 0;
  const out = await withRetry(
    async () => {
      if (++calls < 3) throw new Error("ECONNRESET");
      return "ok";
    },
    { label: "t", baseMs: 1 },
  );
  assert.equal(out, "ok");
  assert.equal(calls, 3);
});

test("retry does not retry permanent errors", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls++;
      throw new PermanentError("X", "bad input");
    }, { label: "t", baseMs: 1 }),
  );
  assert.equal(calls, 1);
});

test("circuit breaker opens, fails fast, then half-opens", async () => {
  const b = new CircuitBreaker("t", { threshold: 2, cooldownMs: 50 });
  const boom = () => Promise.reject(new Error("503 Service Unavailable"));
  await assert.rejects(b.exec(boom));
  await assert.rejects(b.exec(boom));
  assert.equal(b.state, "open");
  await assert.rejects(b.exec(async () => "x"), CircuitOpenError);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(b.state, "half-open");
  assert.equal(await b.exec(async () => "x"), "x");
  assert.equal(b.state, "closed");
});

test("transient classification", () => {
  assert.equal(isTransient({ response: { status: 503 } }), true);
  assert.equal(isTransient({ response: { status: 400 } }), false);
  assert.equal(isTransient(new Error("fetch failed")), true);
});

test("job ids are deterministic per contract + rebalance count", () => {
  assert.equal(deriveJobId(ID, 3n), deriveJobId(ID, 3));
  assert.notEqual(deriveJobId(ID, 3n), deriveJobId(ID, 4n));
  assert.ok(deriveJobId(ID, 0n) < 2n ** 63n);
});

test("drift calculation", () => {
  assert.equal(driftBps({ version: 1, idle: 1000n, deployed: 0n, target_bps: 6000, rebalances: 0n }), 6000);
  assert.equal(driftBps({ version: 1, idle: 400n, deployed: 600n, target_bps: 6000, rebalances: 1n }), 0);
});

test("store: idempotent events, jobs and HTTP idempotency keys", () => {
  const s = new Store(":memory:");
  const ev = { id: "1-1", contractId: ID, ledger: 1, ledgerClosedAt: "", txHash: "h", type: "deposit", topics: [], data: { amount: 5n }, schema: "deposit@v1" };
  assert.equal(s.insertEvent(ev), true);
  assert.equal(s.insertEvent(ev), false);
  s.ensureJob("42", ID, "auto");
  s.updateJob("42", { status: "confirmed" });
  assert.equal(s.ensureJob("42", ID, "http").status, "confirmed", "re-ensuring never resets a finished job");
  assert.deepEqual(s.claimIdempotencyKey("key-12345", "42"), { jobId: "42", created: true });
  assert.deepEqual(s.claimIdempotencyKey("key-12345", "99"), { jobId: "42", created: false });
});
