# Caatinga Keeper: pitch video script (target ≈ 2:45)

Narrated with the author's own cloned voice (VoiceStudio, running locally).
Each `## sceneN` block is one narration clip; the video is cut to the length of each clip.

## scene1: Hook (motion graphics: a hardcoded contract ID shatters)
Every smart contract you deploy is going to change. And every time it does, the backend that depends on it is one hardcoded address away from going dark.

## scene2: Problem (motion graphics: keeper, indexer and bot fail one by one)
Keepers stop rebalancing. Indexers miss events. Bots keep signing for a contract that was replaced an hour ago. On Soroban, upgrades are a feature, but most backends treat them like an outage.

## scene3: Insight and solution (motion graphics: artifacts file becomes the control plane)
Caatinga already knows the truth. Every deploy, upgrade and redeploy is written to a versioned artifacts file. Caatinga Keeper turns that file into a live control plane. It resolves every contract ID from the artifacts, reloads them the moment they change, and checks the code hash on chain before trusting anything.

## scene4: Live demo, deploy (screen: ctg deploy, service boots, first rebalance)
Here is a vault on Stellar testnet, deployed with Caatinga. The service starts, resolves the contract from the artifacts, with no address in the code, and the keeper rebalances using a job ID the contract accepts exactly once.

## scene5: Live demo, upgrade in place (screen: ctg upgrade while running)
Now, the moment that breaks most backends. We upgrade the contract, live. Same ID, new code. The keeper notices, verifies version two on chain, and keeps working. The indexer stores the old and new event formats side by side. No restart.

## scene6: Live demo, redeploy (screen: new contract ID)
Even a full redeploy, with a brand new address, is just another artifact change. The keeper follows it, and the indexer keeps watching the old and the new contract, so no event is lost.

## scene7: Failure handling (screen: chaos, breaker, crash, idempotency)
Then we break it on purpose. The RPC goes down: retries, a circuit breaker, health reports degraded, and it recovers on its own. We crash the service right after a transaction lands. On restart, the job is found on chain and never sent twice. And a duplicated API call, with the same idempotency key, runs only once.

## scene8: Impact and close (motion graphics: use cases, tagline, repo)
This is lifecycle-safe infrastructure for Soroban. Keepers, liquidators, oracles and indexers that keep running while contracts evolve. Keys never touch the repository, every claim is backed by a testnet transaction, and our friction log goes straight back to Caatinga. Caatinga Keeper. Contracts change. Your backend doesn't break.
