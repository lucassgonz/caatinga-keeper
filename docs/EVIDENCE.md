# Evidence: upgrade continuity and failure handling (Stellar testnet)

All transactions below are real and can be checked on
[stellar.expert (testnet)](https://stellar.expert/explorer/testnet). The service process **was not
restarted** between run steps 1→2 or 5→6. Log excerpts are verbatim (timestamps UTC, ANSI colours removed).

## Validation run: 2026-12-10

| # | Step | Contract | Result | Tx |
|---|------|----------|--------|----|
| 1 | `ctg deploy vault` (v1) | `CDGAVFB5…A6PW` | wasm `6ca6a40c…`, service resolves the ID from artifacts | — |
| 1b | Keeper rebalance on v1 | `CDGAVFB5…` | `rebalanced@v1`, moved 1686 | [`e03e4d4c…`](https://stellar.expert/explorer/testnet/tx/e03e4d4cbf942ce7c447e433998db747e6b21f9b3187239254d29592b6d9b621) |
| 2 | **`ctg upgrade vault`** (in-place, service running) | `CDGAVFB5…` (same ID) | wasm `0cb703f5…`, verified on-chain `version()=2` | — |
| 2b | Keeper rebalance on v2, **same process** | `CDGAVFB5…` | `rebalanced@v2` (new `fee` field) | [`d85c3344…`](https://stellar.expert/explorer/testnet/tx/d85c33444893284ffd28109696e0ee0ad76953ec6f807fabd7a71a30ea62fa73) |
| 3 | RPC outage via chaos proxy | `CDGAVFB5…` | retries → breaker OPEN → `/health` 503 → auto-recovery → rebalance | [`b7c182b2…`](https://stellar.expert/explorer/testnet/tx/b7c182b2c00fa927dd178297ba65e7e99ab985847f0e529292e8c91a5aa46ad2) |
| 4 | Crash after the tx landed (`FAULT_CRASH_AFTER_SUBMIT=1`) | `CDGAVFB5…` | restart → job **deduplicated**, no double rebalance | [`8343e601…`](https://stellar.expert/explorer/testnet/tx/8343e601fe09a759368ce0b3dc0cb71b8c08d9df2ee43611830e4df259dcc9d0) |
| 5 | HTTP `POST /jobs/rebalance` with the same `Idempotency-Key` ×3 | `CDGAVFB5…` | `202` then `200 idempotent-replay: true` ×2, same job | [`462546e9…`](https://stellar.expert/explorer/testnet/tx/462546e97e6610c2df069ee8768a6e145bc8030f2b9984be7e0f40b3d38d8158) |
| 6 | **`ctg deploy vault --upgrade`** (redeploy, service running) | → `CDSXLZDK…RLIX` | new ID picked up, old ID still indexed | — |
| 6b | Keeper rebalance on the new contract, **same process** | `CDSXLZDK…` | `rebalanced@v2` | [`7fade2ab…`](https://stellar.expert/explorer/testnet/tx/7fade2aba54b29666cd340f02b9203f05dfb84cc34e263e0f6d5ccb1922a3cdb) |

### 2: in-place upgrade while running

```
20:03:17 INFO  [keeper-svc:artifacts] artifact in-place-upgrade contract=vault contractId=CDGAVFB5ZU33TADGBY7VNEOMOPUMX2DIS6U3BW534WU5DXHADVJ7A6PW wasmHash=0cb703f5ea9c previousHash=6ca6a40c354f generation=2
20:03:17 INFO  [keeper-svc:lifecycle] lifecycle change verified on-chain kind=in-place-upgrade contractId=CDGAVFB5ZU33TADGBY7VNEOMOPUMX2DIS6U3BW534WU5DXHADVJ7A6PW onchainVersion=2
20:03:20 INFO  [keeper-svc:indexer] event upgraded ledger=6181869 contract=CDGAVFB5 schema=upgraded@v1
20:03:35 INFO  [keeper-svc:keeper] drift above threshold, rebalancing driftBps=1763 version=2 jobId=994658206022480869
20:03:42 INFO  [keeper-svc:keeper] rebalance confirmed jobId=994658206022480869 tx=d85c3344...fa73 moved=702 ledger=6181874
20:03:46 INFO  [keeper-svc:indexer] event rebalanced ledger=6181874 contract=CDGAVFB5 schema=rebalanced@v2 data={"deployed":"2388","fee":"0","idle":"1593","moved":"702"}
```

### 3: RPC outage → circuit breaker → recovery

```
20:04:44 WARN  [keeper-svc:rpc] read state failed, retrying attempt=1 of=4 delayMs=201 error=Request failed with status code 503
20:04:54 ERROR [keeper-svc:rpc] circuit "soroban-rpc" OPEN failures=7 cooldownMs=10000
20:04:54 ERROR [keeper-svc:indexer] indexer tick failed (will retry) error=circuit "soroban-rpc" is open; retry in 10s
           GET /health -> HTTP 503 {"status":"degraded","degraded":["rpc circuit open", ...]}
20:05:04 INFO  [keeper-svc:rpc] circuit "soroban-rpc" closed (recovered)
20:05:05 INFO  [keeper-svc:keeper] drift above threshold, rebalancing driftBps=5629 version=2 jobId=6649134697268822078
20:05:11 INFO  [keeper-svc:keeper] rebalance confirmed jobId=6649134697268822078 tx=b7c182b2...6ad2 moved=36285
```

### 4: crash after submit → idempotent recovery

```
20:05:58 INFO  [keeper-svc:keeper] drift above threshold, rebalancing driftBps=4336 version=2 jobId=8954727686196465635
20:06:02 ERROR [keeper-svc:keeper] FAULT INJECTION: crashing after tx landed, before recording it jobId=8954727686196465635 tx=8343e601...c9d0
--- process exited; restarted without the fault flag ---
20:06:07 WARN  [keeper-svc:keeper] resuming unfinished jobs from previous run count=1
20:06:07 WARN  [keeper-svc:keeper] job already executed on-chain; marked deduplicated jobId=8954727686196465635
```

### 5: HTTP idempotency

```
$ curl -X POST localhost:8787/jobs/rebalance -H "Idempotency-Key: demo-...-key"   (x3)
HTTP/1.1 202 Accepted   {"replay":false,"job":{"job_id":"4237745176738996978", ...
HTTP/1.1 200 OK  idempotent-replay: true   {"replay":true,"job":{"job_id":"4237745176738996978", ...
HTTP/1.1 200 OK  idempotent-replay: true   {"replay":true,"job":{"job_id":"4237745176738996978", ...
$ curl -X POST localhost:8787/jobs/rebalance            (no key)
{"error":"Idempotency-Key header (8-128 chars) is required"}
```

### 6: redeploy while running

```
20:06:59 INFO  [keeper-svc:artifacts] artifact redeploy contract=vault contractId=CDSXLZDKYTSZHG5GNJ4XVG5WFPOPKHXFQCRRIX4KYRPGSWW6ZTGSRLIX wasmHash=0cb703f5ea9c previousId=CDGAVFB5ZU33TADGBY7VNEOMOPUMX2DIS6U3BW534WU5DXHADVJ7A6PW
20:06:59 WARN  [keeper-svc:keeper] keeper switched to redeployed contract from=CDGAVFB5... to=CDSXLZDK...
20:06:59 INFO  [keeper-svc:lifecycle] lifecycle change verified on-chain kind=redeploy contractId=CDSXLZDK... onchainVersion=2
20:07:11 INFO  [keeper-svc:keeper] rebalance confirmed jobId=7246562833770181799 tx=7fade2ab...3cdb moved=96922
```

Indexed events by contract and schema after the run (`GET /events/stats`):

```
CDGAVFB5…  deposit     deposit@v1      5
CDGAVFB5…  rebalanced  rebalanced@v1   1
CDGAVFB5…  rebalanced  rebalanced@v2   4
CDGAVFB5…  upgraded    upgraded@v1     1
CDSXLZDK…  deposit     deposit@v1      1
CDSXLZDK…  rebalanced  rebalanced@v2   1
```

## Recorded demo run: 2026-12-10 (the run shown in the video)

The full logs are in [`docs/video-run/service.log`](video-run/service.log) and [`docs/video-run/operator.log`](video-run/operator.log).
`caatinga.artifacts.json` in this repo is the state at the end of this run: current ID `CD26YSWD…UECF` (v2), with every
earlier ID kept in `history[]`.

| Step | Contract | Result | Tx |
|------|----------|--------|----|
| `ctg deploy vault` (v1) + rebalance | `CAC4YDCA…DE6OC` | verified on-chain, v1 | [`99430647…`](https://stellar.expert/explorer/testnet/tx/994306478893d60c38eeb7cc66c8d0193728011ef33bd125cf641c5a66cd8d82) |
| `ctg upgrade vault` (in-place) + rebalance on v2 | `CAC4YDCA…DE6OC` | same ID, `onchainVersion=2` | [`78ad4768…`](https://stellar.expert/explorer/testnet/tx/78ad47683b9f049f088399fdb08f7c092e0c45f08bb7c08887922745815f6a12) |
| `ctg deploy vault --upgrade` (redeploy) + rebalance | `CD26YSWD…UECF` | new ID picked up live | [`0e045373…`](https://stellar.expert/explorer/testnet/tx/0e0453734a327dd083981a16c469f5443061c284a2f8e15391f59087b93b0a18) |
| RPC down → breaker OPEN → recovered → rebalance | `CD26YSWD…UECF` | auto-recovery | [`003646c2…`](https://stellar.expert/explorer/testnet/tx/003646c20ac1dd29a3cbc4b0bbcfd3d6886c4a9e6142523da4c47462787b1141) |
| Crash after tx landed → restart → `deduplicated` | `CD26YSWD…UECF` | no double execution | [`8318d0e0…`](https://stellar.expert/explorer/testnet/tx/8318d0e01b25745ba17d7e765d09a0b97c907e006b65944c4cf5caaedc3a0dfa) |
| HTTP trigger with `Idempotency-Key` (×2) | `CD26YSWD…UECF` | 2nd call = replay | [`c57a4095…`](https://stellar.expert/explorer/testnet/tx/c57a4095e798642717ccb5008ba15fc0bb1170482173d83e7a8f730b12365bb3) |
