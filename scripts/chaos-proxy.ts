/**
 * Chaos proxy in front of Soroban RPC, used to PROVE failure handling.
 *   node scripts/chaos-proxy.ts            (listens on :8799, upstream = testnet RPC)
 * Point the service at it: RPC_URL=http://localhost:8799
 * Control:
 *   curl -X POST localhost:8799/__chaos/down        -> every request 503
 *   curl -X POST localhost:8799/__chaos/flaky?rate=0.5 -> 50% of requests 503
 *   curl -X POST localhost:8799/__chaos/slow?ms=4000   -> add latency
 *   curl -X POST localhost:8799/__chaos/up          -> healthy again
 *   curl localhost:8799/__chaos                     -> current mode + counters
 */
import { createServer } from "node:http";

const PORT = Number(process.env.CHAOS_PORT ?? 8799);
const UPSTREAM = process.env.CHAOS_UPSTREAM ?? "https://soroban-testnet.stellar.org";
let mode: "up" | "down" | "flaky" | "slow" = "up";
let rate = 0.5;
let delayMs = 0;
const counters = { proxied: 0, failed: 0 };

const log = (msg: string) => console.log(`\x1b[33m${new Date().toISOString().slice(11, 19)} [chaos]\x1b[0m ${msg}`);

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname.startsWith("/__chaos")) {
    const action = url.pathname.split("/")[2];
    if (req.method === "POST" && action) {
      if (action === "flaky") rate = Number(url.searchParams.get("rate") ?? 0.5);
      if (action === "slow") delayMs = Number(url.searchParams.get("ms") ?? 4000);
      if (action === "up") delayMs = 0;
      mode = action as typeof mode;
      log(`mode -> ${mode.toUpperCase()}${mode === "flaky" ? ` (rate ${rate})` : ""}${mode === "slow" ? ` (${delayMs}ms)` : ""}`);
    }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ mode, rate, delayMs, ...counters }));
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (mode === "down" || (mode === "flaky" && Math.random() < rate)) {
    counters.failed++;
    res.writeHead(503, { "content-type": "text/plain" });
    return res.end("chaos: upstream unavailable");
  }
  if (mode === "slow") await new Promise((r) => setTimeout(r, delayMs));
  try {
    const up = await fetch(UPSTREAM + url.pathname + url.search, {
      method: req.method,
      headers: { "content-type": req.headers["content-type"] ?? "application/json" },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    counters.proxied++;
    res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await up.arrayBuffer()));
  } catch (e) {
    counters.failed++;
    res.writeHead(502);
    res.end(String(e));
  }
}).listen(PORT, () => log(`listening on http://localhost:${PORT} -> ${UPSTREAM}`));
