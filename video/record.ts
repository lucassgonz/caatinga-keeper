/**
 * Automated demo recorder. Runs the REAL demo on Stellar testnet and
 * captures a composed 1920x1080 "studio" view (dashboard + operator terminal
 * + service log + captions) as smooth video, with animated camera moves with headless Edge/Chrome.
 *
 *   node video/record.ts
 *
 * Output: video/build/demo-raw.mp4 (smooth 30fps), video/build/beats.json,
 *         docs/video-run/{operator,service}.log (evidence)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startCapture, encodeCapture } from "./capture.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUILD = join(ROOT, "video", "build");
const EVID = join(ROOT, "docs", "video-run");
const CHANNEL = process.env.BROWSER_CHANNEL ?? "msedge";

const state = { scene: 0, focus: "none", caption: "Preparing…", sub: "", dashReload: 0, op: [] as string[], svc: [] as string[] };
const opAll: string[] = [];
const svcAll: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOISE = /Stellar CLI 30\.0\.1 is newer|Pin Stellar CLI|NativeCommandError|^\s*$/;

function sink(target: string[], all: string[]) {
  let buf = "";
  return (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (NOISE.test(l)) continue;
      target.push(l);
      all.push(l);
      if (target.length > 400) target.splice(0, 200);
    }
  };
}
const opLine = (l: string) => {
  state.op.push(l);
  opAll.push(l);
};

// ---------- studio server ----------
const studio = createServer((req, res) => {
  if (req.url?.startsWith("/state")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(state));
  }
  if (req.url?.startsWith("/slides")) {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(readFileSync(join(ROOT, "video", "slides.html")));
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(readFileSync(join(ROOT, "video", "studio.html")));
}).listen(8790);

// ---------- process helpers ----------
const baseEnv = { ...process.env, CAATINGA_SKIP_UPDATE_CHECK: "true", LOG_FORMAT: "pretty" };
delete (baseEnv as any).KEEPER_SECRET;

function run(cmd: string, display = cmd): Promise<number> {
  opLine(`$ ${display}`);
  return new Promise((resolve) => {
    const p = spawn(cmd, { shell: true, cwd: ROOT, env: baseEnv });
    const s = sink(state.op, opAll);
    p.stdout.on("data", s);
    p.stderr.on("data", s);
    p.on("close", (code) => resolve(code ?? 0));
  });
}

let svc: ChildProcess | undefined;
const svcEnv = {
  ...baseEnv,
  LOG_FORMAT: "pretty",
  RPC_URL: "http://localhost:8799",
  DB_PATH: "data/video.db",
  KEEPER_INTERVAL_MS: "5000",
  INDEXER_INTERVAL_MS: "3000",
  ARTIFACT_POLL_MS: "1000",
  INDEXER_START_LEDGER_BACK: "5",
};
function startService(extra: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, ["src/index.ts"], { cwd: ROOT, env: { ...svcEnv, ...extra } });
  const s = sink(state.svc, svcAll);
  p.stdout!.on("data", s);
  p.stderr!.on("data", s);
  svc = p;
  const from = svcAll.length;
  void waitFor(/API listening/, 30_000, from).then(() => state.dashReload++);
  return p;
}
async function stopService() {
  if (!svc || svc.exitCode !== null) return;
  const p = svc;
  p.kill();
  await new Promise((r) => p.once("exit", r));
}

async function waitFor(re: RegExp, timeoutMs = 120_000, from = 0): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (svcAll.slice(from).some((l) => re.test(l.replace(/\x1b\[[0-9;]*m/g, "")))) return true;
    await sleep(300);
  }
  console.warn("timeout waiting for", re);
  return false;
}
const mark = () => svcAll.length;
const chaos = (mode: string) => fetch(`http://localhost:8799/__chaos/${mode}`, { method: "POST" });
const caption = (scene: number, text: string, sub = "") => Object.assign(state, { scene, caption: text, sub });

// ---------- frame capture ----------
mkdirSync(BUILD, { recursive: true });
mkdirSync(EVID, { recursive: true });

const browser = await chromium.launch({ channel: CHANNEL, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });

const page = await ctx.newPage();
await page.goto("http://localhost:8790/");
await page.waitForTimeout(500);
const CAP = join(BUILD, "cap-demo");
const cap = await startCapture(page, CAP);
/** A beat = a moment worth keeping in the edit: window [t+off, t+off+len] of the raw capture. */
const beats: { scene: number; t: number; len: number; note: string }[] = [];
let curScene = 0;
const beginScene = (id: number) => { curScene = id; };
const endScene = () => {};
const focus = async (name: string, settle = 0) => { state.focus = name; if (settle) await sleep(settle); };
const beat = (note: string, len: number, off = 0) => beats.push({ scene: curScene, t: Math.max(0, cap.now() + off), len, note });

// ---------- the demo ----------
const chaosProc = spawn(process.execPath, ["scripts/chaos-proxy.ts"], { cwd: ROOT, env: baseEnv, stdio: "ignore" });
rmSync(join(ROOT, "data", "video.db"), { force: true });
rmSync(join(ROOT, "data", "video.db-wal"), { force: true });
rmSync(join(ROOT, "data", "video.db-shm"), { force: true });
await sleep(800);

try {
  // ===== Scene 4: deploy & run =====
  beginScene(4);
  caption(1, "Deploy the vault (v1) with Caatinga", "ctg deploy writes the contract ID to caatinga.artifacts.json");
  await focus("op");
  await run("node scripts/set-contract-version.mjs 1", "npm run contract:v1");
  await run("npx ctg build vault");
  await run("npx ctg deploy vault --force --network testnet --source deployer --no-generate -y", "npx ctg deploy vault --network testnet --source deployer");
  beat("deploy done", 4, -1.8);
  caption(1, "Service resolves the contract from the artifacts", "no hardcoded IDs · wasm hash verified on-chain");
  opLine("$ npm start");
  await focus("svc");
  let m = mark();
  startService();
  await waitFor(/lifecycle change verified on-chain kind=initial/, 60_000, m);
  beat("svc verified initial", 3.5, -1.5);
  await sleep(2500);
  await focus("artifact", 1600);
  beat("artifact card", 3, -1.4);
  await sleep(1800);
  caption(1, "Keeper rebalances with a one-time job ID", "rebalance(job_id) is accepted by the contract exactly once");
  await focus("dash");
  m = mark();
  await run("node scripts/traffic.ts 1 1", "npm run traffic");
  await waitFor(/rebalance confirmed/, 90_000, m);
  await focus("jobs", 300);
  beat("jobs confirmed", 3.5, 0);
  await sleep(4000);

  // ===== Scene 5: in-place upgrade =====
  beginScene(5);
  caption(2, "Live upgrade: ctg upgrade while the service runs", "same contract ID · new wasm hash");
  await focus("op");
  await run("node scripts/set-contract-version.mjs 2", "npm run contract:v2");
  m = mark();
  await run("npx ctg upgrade vault --network testnet --source deployer -y", "npx ctg upgrade vault --network testnet --source deployer");
  beat("upgrade done", 4.2, -2);
  caption(2, "Artifact change detected · v2 verified on-chain", "no restart · no config change");
  await focus("svc");
  await waitFor(/lifecycle change verified on-chain kind=in-place-upgrade/, 90_000, m);
  beat("svc verified in-place", 4, -0.8);
  await sleep(3500);
  await focus("breaker", 1500);
  beat("v2 card", 3.5, -1.3);
  await sleep(2200);
  caption(2, "Indexer stores old and new event shapes side by side", "rebalanced@v1 and rebalanced@v2");
  await focus("dash");
  m = mark();
  await run("node scripts/traffic.ts 1 1", "npm run traffic");
  await waitFor(/rebalance confirmed/, 90_000, m);
  await waitFor(/rebalanced@v2/, 30_000, m);
  await focus("events", 300);
  beat("events v2", 4.5, 0);
  await sleep(5000);

  // ===== Scene 6: redeploy =====
  beginScene(6);
  caption(3, "Redeploy: a brand-new contract ID", "the old ID moves to history[] in the artifacts");
  await focus("op");
  m = mark();
  await run("npx ctg deploy vault --upgrade --network testnet --source deployer --no-generate -y", "npx ctg deploy vault --upgrade --network testnet --source deployer");
  beat("redeploy done", 4, -2.2);
  caption(3, "Keeper follows the new contract automatically", "indexer keeps watching both IDs, so no late event is lost");
  await focus("artifact");
  await waitFor(/lifecycle change verified on-chain kind=redeploy/, 90_000, m);
  await sleep(1500);
  beat("artifact new id", 4, -0.3);
  await sleep(4000);
  await focus("dash");
  m = mark();
  await run("node scripts/traffic.ts 1 1", "npm run traffic");
  await waitFor(/rebalance confirmed/, 90_000, m);
  await focus("jobs", 300);
  beat("jobs on new id", 3.5, 0);
  await sleep(4000);

  // ===== Scene 7: failures =====
  beginScene(7);
  caption(4, "Failure 1: the RPC goes down", "backoff + jitter → circuit breaker opens → /health degraded");
  await focus("op");
  opLine("$ curl -X POST localhost:8799/__chaos/down");
  await chaos("down");
  beat("chaos down", 2.2, -0.3);
  await sleep(2000);
  await focus("breaker");
  m = mark();
  await run("node scripts/traffic.ts 1 1", "npm run traffic   # deposit via another RPC");
  await waitFor(/circuit "soroban-rpc" OPEN/, 90_000, m);
  await sleep(1200);
  beat("breaker open", 3.2, -0.6);
  await sleep(5000);
  caption(4, "RPC back: the breaker recovers on its own", "pending work resumes with no manual action");
  opLine("$ curl -X POST localhost:8799/__chaos/up");
  await focus("svc");
  m = mark();
  await chaos("up");
  await waitFor(/closed \(recovered\)/, 60_000, m);
  beat("recovered", 3, -0.8);
  await waitFor(/rebalance confirmed/, 90_000, m);
  await sleep(3000);

  caption(4, "Failure 2: crash right after a transaction lands", "fault injection: FAULT_CRASH_AFTER_SUBMIT=1");
  opLine("$ kill keeper-service");
  await stopService();
  await run("node scripts/traffic.ts 1 1", "npm run traffic");
  opLine("$ FAULT_CRASH_AFTER_SUBMIT=1 npm start");
  m = mark();
  const faulty = startService({ FAULT_CRASH_AFTER_SUBMIT: "1" });
  await waitFor(/FAULT INJECTION/, 120_000, m);
  await new Promise((r) => (faulty.exitCode !== null ? r(null) : faulty.once("exit", r)));
  opLine("  -> process died (exit 137)");
  beat("crash", 3, -1.5);
  await sleep(2500);
  caption(4, "Restart: job found on-chain → deduplicated, never sent twice", "deterministic job ID + on-chain job_done check");
  opLine("$ npm start");
  m = mark();
  startService();
  await waitFor(/deduplicated/, 60_000, m);
  await sleep(2500);
  await focus("jobs", 1500);
  beat("dedup", 3.5, -1.2);
  await sleep(3000);

  caption(4, "Failure 3: duplicate HTTP requests run once", "same Idempotency-Key → original job replayed");
  await focus("op", 1300);
  const key = `demo-${Date.now()}`;
  for (let i = 0; i < 2; i++) {
    opLine(`$ curl -X POST localhost:8787/jobs/rebalance -H "Idempotency-Key: ${key}"`);
    const r = await fetch("http://localhost:8787/jobs/rebalance", { method: "POST", headers: { "Idempotency-Key": key } });
    const b = (await r.json()) as any;
    opLine(`  HTTP ${r.status}${r.headers.get("idempotent-replay") ? "  idempotent-replay: true" : ""}  job=${b.job?.job_id} status=${b.job?.status}`);
    await sleep(1500);
  }
  beat("idempotency", 4, -3.3);
  await sleep(2000);
} finally {
  const res = await cap.stop();
  await browser.close();
  await stopService();
  chaosProc.kill();
  studio.close();
  const strip = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
  writeFileSync(join(EVID, "operator.log"), opAll.map(strip).join("\n"));
  writeFileSync(join(EVID, "service.log"), svcAll.map(strip).join("\n"));
  encodeCapture(CAP, join(BUILD, "demo-raw.mp4"));
  writeFileSync(join(BUILD, "beats.json"), JSON.stringify({ seconds: res.seconds, frames: res.frames, beats }, null, 2));
  console.log(`done: ${res.frames} frames in ${res.seconds.toFixed(0)}s`, beats);
}
