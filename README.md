# Chaos Lab

Chaos Lab breaks a simulated online shop and scores how well someone finds the root cause. That someone can be a rules engine, Claude, or you.

```bash
npm install
npm start          # http://127.0.0.1:4700 (needs Node 24+)
```

Failures are not scripted. Eleven services handle requests in a discrete-event simulation, with limited workers, queues, connection pools, timeouts, retries and caches. A fault changes one parameter, and the symptoms follow from that. Turn off the catalog's cache, for example, and the stock database is overloaded two hops away while the catalog's own code is fine.

Every run depends only on its fault, target and seed, so it can be repeated exactly.

## Command line

```bash
npm run lab -- list
npm run lab -- run cache_off --seed 1 --agent tracer
npm run bench -- --agent tracer                  # all faults, 3 seeds
npm run bench -- --agent tracer --min-points 95  # exits 1 below 95, for CI
npm test
```

## Faults

| Fault | What breaks | Recorded change |
|---|---|---|
| `slow_code` | a deploy makes a service slow | yes |
| `error_bug` | a deploy makes some requests crash | yes |
| `pool_shrink` | too few connections to a healthy dependency | yes |
| `timeout_cut` | the caller gives up too early | yes |
| `cache_off` | a cache stops working | yes |
| `capacity_loss` | workers die | no |
| `dependency_slow` | the bank slows down | no |
| `network_latency` | one link gets slow | no |
| `traffic_surge` | about three times the users | no |

Each fault comes in variants. `clean` lists only the real change. `decoys` adds three harmless ones, at least one of them just before the fault. `blind` adds the decoys but leaves out the real change, so the right answer is that no listed change is to blame.

## Scoring

An answer names a service (40 points), a kind of fault (35) and the responsible change or none (25). The benchmark also reports how often an innocent change was blamed, and the Brier score of the stated confidence (0 is best; always saying 50% gives 0.25). An investigation that fails counts as zero. Runs where users noticed nothing raise no alert and are not scored.

| Agent | Points | Solved | Innocent blamed | Brier |
|---|---|---|---|---|
| `loudest`: blames the worst symptoms and the latest change | 61 | 23% | 39% | 0.25 |
| `tracer`: rules that compare both ends of each call | 97 | 93% | 6% | 0.06 |
| `claude` | not measured yet | | | |

These are averages over 232 scored runs (seeds 1 to 3). The rules in `tracer` were written with these faults in mind, so its score shows that the faults can be found from the telemetry. It does not show how those rules would do on a real system.

## The Claude agent

```bash
ant auth login     # or set ANTHROPIC_API_KEY
npm run lab -- run pool_shrink --agent claude
```

It uses `claude-opus-5-5` (change it with `CHAOS_MODEL`) and may fall back to another model if a request is declined. A full benchmark is more than 200 investigations with several requests each, so start with `--fault` and `--seeds 1`.

## Adding an agent

Write an `Agent` in `src/agents/` and add it to `AGENTS` in `src/agents/index.ts`. It receives the incident and a `Toolbox` with metrics, logs, traces and changes. The true cause is kept outside both.

## Layout

| File | |
|---|---|
| `src/system.ts` | the healthy shop |
| `src/faults.ts` | faults and decoys |
| `src/engine.ts` | the simulation and its telemetry |
| `src/experiment.ts` | one run: fault, alert, change list, sealed truth |
| `src/tools.ts` | what an investigator can see |
| `src/score.ts`, `src/bench.ts` | scoring and benchmark |
| `src/server.ts`, `web/index.html` | the web lab, reachable from this computer only |
