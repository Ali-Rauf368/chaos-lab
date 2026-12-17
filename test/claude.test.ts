import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { investigate } from "../src/bench.ts";
import { runExperiment } from "../src/experiment.ts";

/** Runs the Claude agent against a scripted stand-in for the Messages API. */
async function withFakeApi(replies: object[], f: (requests: any[]) => Promise<void>) {
  const requests: any[] = [];
  const s = http.createServer(async (req, res) => {
    let text = ""; for await (const c of req) text += c;
    requests.push(JSON.parse(text));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "fake", usage: { input_tokens: 10, output_tokens: 5 }, ...replies.shift() }));
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  const old = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  process.env.ANTHROPIC_API_KEY = "test";
  try { await f(requests); } finally {
    for (const [k, v] of [["ANTHROPIC_BASE_URL", old.url], ["ANTHROPIC_API_KEY", old.key]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    s.closeAllConnections(); s.close();
  }
}
const use = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

test("claude agent: runs tools, reports a rejected answer back, then scores the corrected one", async () => {
  const exp = runExperiment({ fault: "capacity_loss", target: "search", seed: 1 });
  const good = { service: "search", kind: "capacity_loss", changeId: null, confidence: 0.9, reasoning: "workers fell" };
  await withFakeApi([
    { stop_reason: "tool_use", content: [use("a", "service_health", {}), use("b", "query_metric", { service: "search", metric: "nope" })] },
    { stop_reason: "tool_use", content: [use("c", "submit_diagnosis", { ...good, service: "nowhere" })] },
    { stop_reason: "tool_use", content: [use("d", "submit_diagnosis", good)] },
  ], async (requests) => {
    const r = await investigate(exp, "claude");
    assert.equal(r.error, undefined);
    assert.equal(r.score!.points, 100);
    assert.deepEqual(r.usage, { input: 30, output: 15 });
    const results = requests[1].messages.at(-1).content;
    assert.deepEqual(results.map((x: any) => [x.tool_use_id, !!x.is_error]), [["a", false], ["b", true]]);
    assert.equal(requests[2].messages.at(-1).content[0].is_error, true);
    assert.ok(!JSON.stringify(requests).includes(exp.truth.summary));
  });
});

test("claude agent: a refusal is a failed investigation, not a crash", async () => {
  await withFakeApi([{ stop_reason: "refusal", content: [] }], async () => {
    const r = await investigate(runExperiment({ fault: "capacity_loss", target: "search", seed: 1 }), "claude");
    assert.match(r.error!, /declined/); assert.equal(r.score, null);
  });
});
