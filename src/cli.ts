import fs from "node:fs";
import { parseArgs } from "node:util";
import { AGENTS } from "./agents/index.ts";
import { bench, investigate, toMarkdown } from "./bench.ts";
import { runExperiment, VARIANTS, type Variant } from "./experiment.ts";
import { FAULTS, faultOf } from "./faults.ts";

const HELP = `chaos-lab

  serve  [--port 4700]                               open the lab in a browser
  list                                               faults, targets and agents
  run <fault> [--target t] [--variant v] [--seed n] [--agent a]
  bench [--agent a] [--seeds 3] [--fault f] [--min-points n]
                                                     score an agent; writes out/<agent>.json and .md

Variants: ${VARIANTS.join(", ")}`;

const whole = (name: string, v: string, min: number) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be a whole number, at least ${min}`);
  return n;
};

async function main() {
  const { values: o, positionals: [cmd, arg] } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: process.env.PORT ?? "4700" }, target: { type: "string" }, variant: { type: "string", default: "decoys" },
      seed: { type: "string", default: "1" }, seeds: { type: "string", default: "3" }, agent: { type: "string", default: "tracer" },
      fault: { type: "string" }, "min-points": { type: "string" },
    },
  });
  if (!AGENTS[o.agent]) throw new Error(`--agent must be one of ${Object.keys(AGENTS).join(", ")}`);
  if (!VARIANTS.includes(o.variant as Variant)) throw new Error(`--variant must be one of ${VARIANTS.join(", ")}`);

  if (cmd === "serve") {
    const { serve } = await import("./server.ts");
    const port = whole("port", o.port, 0);
    const s = await serve(port);
    console.log(`Chaos Lab is running at http://127.0.0.1:${(s.address() as { port: number }).port}`);
  } else if (cmd === "list") {
    for (const f of FAULTS) console.log(`${f.kind.padEnd(16)} ${f.description}\n${" ".repeat(17)}targets: ${f.targets.join(", ")}`);
    console.log("\nAgents");
    for (const [n, a] of Object.entries(AGENTS)) console.log(`${n.padEnd(16)} ${a.about}`);
  } else if (cmd === "run") {
    const exp = runExperiment({ fault: arg ?? "", target: o.target, variant: o.variant as Variant, seed: whole("seed", o.seed, 0) });
    if (!exp.incident) { console.log(`No alert: ${exp.truth.summary}, but users did not notice. Try another seed.`); return; }
    console.log(`ALERT at ${exp.incident.alert.t / 1000}s  ${exp.incident.alert.title}\n`);
    const r = await investigate(exp, o.agent, (s) => console.log(`  ${(s.tool ?? "").padEnd(18)} ${s.note}`));
    console.log(`\nTruth      ${exp.truth.summary} (change ${exp.truth.changeId ?? "none listed"})`);
    if (!r.diagnosis || !r.score) { console.error(`Agent failed: ${r.error}`); process.exitCode = 1; return; }
    const d = r.diagnosis;
    console.log(`Diagnosis  ${d.kind} at ${d.service}, change ${d.changeId ?? "none"}, confidence ${Math.round(d.confidence * 100)}%\n           ${d.reasoning}\nScore      ${r.score.points}/100${r.score.blamedInnocent ? "  (blamed an innocent change)" : ""}`);
  } else if (cmd === "bench") {
    const seeds = Array.from({ length: whole("seeds", o.seeds, 1) }, (_, i) => i + 1);
    const min = o["min-points"] === undefined ? null : Number(o["min-points"]);
    if (min !== null && !Number.isFinite(min)) throw new Error("--min-points must be a number");
    const report = await bench(o.agent, seeds, (r) => console.log(`${!r.impact ? "·  no alert" : r.error ? `!  ${r.error}` : `${r.score!.solved ? "✓" : "✗"} ${String(r.score!.points).padStart(3)}`}  ${r.fault} ${r.target} ${r.variant} #${r.seed}${r.score && !r.score.solved ? `  → ${r.diagnosis!.kind} at ${r.diagnosis!.service}` : ""}`), o.fault ? [faultOf(o.fault).kind] : undefined);
    fs.mkdirSync("out", { recursive: true });
    fs.writeFileSync(`out/${o.agent}.json`, JSON.stringify(report, null, 2) + "\n");
    fs.writeFileSync(`out/${o.agent}.md`, toMarkdown(report));
    console.log("\n" + toMarkdown(report));
    if (min !== null && report.overall.points < min) { console.error(`Average ${report.overall.points.toFixed(1)} is below --min-points ${min}`); process.exitCode = 1; }
  } else {
    console.log(HELP);
    if (cmd && cmd !== "help") process.exitCode = 1;
  }
}
main().catch((e: Error) => { console.error(e.message); process.exitCode = 1; });
