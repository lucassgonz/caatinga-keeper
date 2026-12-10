import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ArtifactResolver } from "./artifacts.ts";
import { json, type Store } from "./db.ts";
import type { Indexer } from "./indexer.ts";
import type { Keeper } from "./keeper.ts";
import type { LifecycleMonitor } from "./lifecycle.ts";
import type { Logger } from "./logger.ts";
import type { SorobanGateway } from "./soroban.ts";

interface Deps {
  resolver: ArtifactResolver;
  store: Store;
  indexer: Indexer;
  keeper: Keeper;
  lifecycle: LifecycleMonitor;
  gw: SorobanGateway;
  log: Logger;
  startedAt: string;
}

const dashboard = () => readFileSync(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8");

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(json(body));
}

export function health(d: Deps) {
  const breaker = d.gw.breaker.snapshot();
  const artifacts = d.resolver.status();
  const lc = d.lifecycle.status();
  const degraded: string[] = [];
  if (breaker.state !== "closed") degraded.push(`rpc circuit ${breaker.state}`);
  if (!artifacts.healthy) degraded.push("artifacts invalid (serving last known-good)");
  if (lc.drift) degraded.push("artifact/on-chain drift");
  if (d.indexer.status().lastError) degraded.push("indexer erroring");
  return {
    status: degraded.length ? "degraded" : "ok",
    degraded,
    uptimeSec: Math.round((Date.now() - Date.parse(d.startedAt)) / 1000),
    rpc: { url: d.gw.rpcUrl, circuit: breaker },
    artifacts,
    lifecycle: lc,
    indexer: d.indexer.status(),
    keeper: d.keeper.status(),
  };
}

export function startApi(d: Deps, port: number) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(dashboard());
      }
      if (req.method === "GET" && url.pathname === "/health") {
        const h = health(d);
        return send(res, h.status === "ok" ? 200 : 503, h);
      }
      if (req.method === "GET" && url.pathname === "/contracts") {
        const cur = d.resolver.current();
        return send(res, 200, {
          resolvedFrom: d.resolver.status().path,
          current: cur,
          onchain: d.lifecycle.status(),
          knownContractIds: d.resolver.knownContractIds(),
          lifecycle: d.store.lifecycle(),
        });
      }
      if (req.method === "GET" && url.pathname === "/vault/state") {
        const { contractId } = d.resolver.current();
        return send(res, 200, { contractId, state: await d.keeper.readState(contractId) });
      }
      if (req.method === "GET" && url.pathname === "/events") {
        const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 50) || 50);
        return send(res, 200, {
          events: d.store.queryEvents({
            type: url.searchParams.get("type") ?? undefined,
            contractId: url.searchParams.get("contract") ?? undefined,
            sinceLedger: Number(url.searchParams.get("since") ?? 0) || undefined,
            limit,
          }),
        });
      }
      if (req.method === "GET" && url.pathname === "/events/stats") {
        return send(res, 200, { stats: d.store.eventStats() });
      }
      if (req.method === "GET" && url.pathname === "/jobs") {
        return send(res, 200, { jobs: d.store.listJobs(Number(url.searchParams.get("limit") ?? 50) || 50) });
      }
      if (req.method === "POST" && url.pathname === "/jobs/rebalance") {
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || key.length < 8 || key.length > 128) {
          return send(res, 400, { error: "Idempotency-Key header (8-128 chars) is required" });
        }
        const { jobId, contractId } = await d.keeper.trigger("http");
        const claim = d.store.claimIdempotencyKey(key, jobId.toString());
        if (!claim.created) {
          return send(res, 200, { replay: true, job: d.store.getJob(claim.jobId) ?? { job_id: claim.jobId, status: "pending" } }, {
            "idempotent-replay": "true",
          });
        }
        const job = await d.keeper.execute(jobId, contractId, "http");
        return send(res, job.status === "failed" ? 422 : 202, { replay: false, job });
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      d.log.error("api error", { path: url.pathname, error: (e as Error).message });
      send(res, 502, { error: (e as Error).message });
    }
  });
  server.listen(port, () => d.log.info(`API listening on http://localhost:${port}`));
  return server;
}
