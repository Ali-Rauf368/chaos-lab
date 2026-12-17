import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type http from "node:http";
import { bench, investigate } from "../src/bench.ts";
import { simulate } from "../src/engine.ts";
import { findAlert, runExperiment, type Truth } from "../src/experiment.ts";
import { FAULTS } from "../src/faults.ts";
import { score } from "../src/score.ts";
import { serve } from "../src/server.ts";
import { parseDiagnosis, Toolbox } from "../src/tools.ts";

test("the same seed gives the same run, another seed does not", () => {
  const run = (seed: number) => JSON.stringify(simulate({ seed, durationMs: 40_000 }));
  assert.equal(run(5), run(5));
  assert.notEqual(run(5), run(6));
});

test("naming the target that the seed would pick changes nothing", () => {
  const a = runExperiment({ fault: "cache_off", seed: 1 }), b = runExperiment({ fault: "cache_off", target: "catalog>inventory", seed: 1 });
  assert.deepEqual(a.truth, b.truth);
  assert.deepEqual(a.incident, b.incident);
});

test("a healthy system raises no alert", () => {
  for (let seed = 1; seed <= 6; seed++) assert.equal(findAlert(simulate({ seed, durationMs: 240_000 })), null, `seed ${seed}`);
});

test("every fault and target can raise an alert, and only after the fault", () => {
  for (const f of FAULTS) for (const target of f.targets) {
    const hit = [1, 2, 3].map((seed) => runExperiment({ fault: f.kind, target, seed })).filter((e) => e.incident);
    assert.ok(hit.length, `${f.kind} ${target} is never noticed`);
    for (const e of hit) assert.ok(e.incident!.alert.t > e.truth.faultAt);
  }
});

test("disabling the cache overloads the database two hops away", () => {
  const e = runExperiment({ fault: "cache_off", seed: 1 });
  const db = new Toolbox(e.incident!).serviceHealth().find((s) => s.service === "stock-db")!;
  assert.ok(db.rps.after > 1.5 * db.rps.before);
  assert.ok(db.utilization.after > db.utilization.before + 0.25);
});

test("the blind variant hides the real change; clean lists only that one", () => {
  const blind = runExperiment({ fault: "slow_code", variant: "blind", seed: 2 });
  assert.equal(blind.truth.changeId, null);
  assert.ok(!blind.incident!.changes.some((c) => c.message === "Refactor response enrichment"));
  const clean = runExperiment({ fault: "slow_code", variant: "clean", seed: 2 });
  assert.deepEqual(clean.incident!.changes.map((c) => c.id), [clean.truth.changeId]);
});

test("the incident does not contain the sealed answer", () => {
  for (const f of FAULTS) {
    const e = runExperiment({ fault: f.kind, seed: 4 });
    const text = JSON.stringify(e.incident);
    assert.ok(!text.includes(e.truth.summary));
    assert.ok(!text.includes(`"${f.kind}"`));
  }
});

test("scoring", () => {
  const truth: Truth = { kind: "network_latency", services: ["a", "b"], changeId: null, summary: "", faultAt: 0 };
  const d = { service: "b", kind: "network_latency" as const, changeId: null, confidence: 1, reasoning: "" };
  assert.deepEqual(score(d, truth), { points: 100, service: true, kind: true, change: true, solved: true, blamedInnocent: false, brier: 0 });
  const wrong = score({ ...d, changeId: "abc" }, truth);
  assert.equal(wrong.points, 75);
  assert.equal(wrong.blamedInnocent, true);
  assert.equal(wrong.brier, 1);
});

test("diagnoses are validated", () => {
  const inc = runExperiment({ fault: "slow_code", seed: 1 }).incident!;
  const ok = { service: "search", kind: "slow_code", changeId: null, confidence: 0.5 };
  assert.equal(parseDiagnosis(ok, inc).service, "search");
  for (const bad of [null, { ...ok, service: "nope" }, { ...ok, kind: "toString" }, { ...ok, changeId: "zzz" }, { ...ok, confidence: NaN }, { ...ok, confidence: 2 }]) assert.throws(() => parseDiagnosis(bad, inc));
});

test("the rules agent beats the baseline", async () => {
  const [t, l] = [await bench("tracer", [11]), await bench("loudest", [11])];
  assert.equal(t.failed + l.failed, 0);
  assert.ok(t.overall.points > l.overall.points + 20, `${t.overall.points} vs ${l.overall.points}`);
});

test("an unknown agent is refused", async () => {
  await assert.rejects(investigate(runExperiment({ fault: "slow_code", seed: 1 }), "toString"), /unknown agent/);
});

let server: http.Server, url: string;
before(async () => { server = await serve(0); url = `http://127.0.0.1:${(server.address() as { port: number }).port}`; });
after(() => server.close());
const post = async (path: string, body: unknown) => {
  const r = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};

test("server: a mystery stays sealed until someone answers", async () => {
  const e = await post("/api/experiments", {});
  assert.equal(e.status, 201);
  assert.ok(e.body.incident);
  assert.ok(!("truth" in e.body) && !JSON.stringify(e.body).includes("faultAt"));
  const r = await post(`/api/experiments/${e.body.id}/diagnose`, { diagnosis: { service: "gateway", kind: "traffic_surge", changeId: null, confidence: 0.3 } });
  assert.equal(r.status, 200);
  assert.ok(r.body.truth.summary);
  assert.equal((await post(`/api/experiments/${e.body.id}/diagnose`, { agent: "tracer" })).status, 200);
});

test("server: bad requests are refused", async () => {
  assert.equal((await post("/api/experiments", { fault: "nope" })).status, 400);
  assert.equal((await post("/api/experiments", { fault: "slow_code", target: "bank" })).status, 400);
  assert.equal((await post("/api/experiments/none/diagnose", { agent: "tracer" })).status, 404);
  assert.equal((await fetch(url + "/api/experiments", { method: "POST", body: "{}" })).status, 415);
});
