import { AGENTS, type Step } from "./agents/index.ts";
import { runExperiment, VARIANTS, type Experiment, type Variant } from "./experiment.ts";
import { FAULTS } from "./faults.ts";
import { score, type Score } from "./score.ts";
import { Toolbox, type Diagnosis } from "./tools.ts";

export interface Investigation { diagnosis: Diagnosis | null; score: Score | null; steps: Step[]; usage: { input: number; output: number }; error?: string }

export async function investigate(exp: Experiment, agent: string, onStep: (s: Step) => void = () => {}): Promise<Investigation> {
  const a = Object.hasOwn(AGENTS, agent) ? AGENTS[agent] : undefined;
  if (!a) throw new Error(`unknown agent "${agent}"; choose one of ${Object.keys(AGENTS).join(", ")}`);
  if (!exp.incident) throw new Error("this run raised no alert, so there is nothing to investigate");
  const steps: Step[] = [], usage = { input: 0, output: 0 };
  try {
    const diagnosis = await a.run({ incident: exp.incident, tools: new Toolbox(exp.incident), usage, step: (s) => { steps.push(s); onStep(s); } });
    return { diagnosis, score: score(diagnosis, exp.truth), steps, usage };
  } catch (e) {
    return { diagnosis: null, score: null, steps, usage, error: explain(e as Error) };
  }
}

const explain = (e: Error) => (/resolve authentication/.test(e.message) ? "no Anthropic credentials; run `ant auth login` or set ANTHROPIC_API_KEY" : e.message);

export interface Row { fault: string; target: string; variant: Variant; seed: number; impact: boolean; diagnosis: Diagnosis | null; score: Score | null; error?: string }
export interface Summary { cases: number; points: number; solved: number; service: number; kind: number; blamedInnocent: number; brier: number }
export interface Report { agent: string; noImpact: number; failed: number; overall: Summary; byFault: Record<string, Summary>; byVariant: Record<string, Summary>; usage: { input: number; output: number }; rows: Row[] }

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
function summarise(rows: Row[]): Summary {
  // an agent that crashed gets zero points, so failing cannot beat a wrong answer
  const s = rows.map((r) => r.score);
  return {
    cases: s.length, points: mean(s.map((x) => x?.points ?? 0)), solved: mean(s.map((x) => +(x?.solved ?? false))),
    service: mean(s.map((x) => +(x?.service ?? false))), kind: mean(s.map((x) => +(x?.kind ?? false))),
    blamedInnocent: mean(s.map((x) => +(x?.blamedInnocent ?? false))), brier: mean(s.map((x) => x?.brier ?? 1)),
  };
}
const groupBy = (rows: Row[], key: (r: Row) => string) => Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([k, v]) => [k, summarise(v!)]));

export async function bench(agent: string, seeds: number[], onRow: (r: Row) => void = () => {}, faults: string[] = FAULTS.map((f) => f.kind)): Promise<Report> {
  const rows: Row[] = [], usage = { input: 0, output: 0 };
  for (const f of FAULTS.filter((x) => faults.includes(x.kind))) for (const target of f.targets) for (const seed of seeds) {
    const recorded = runExperiment({ fault: f.kind, target, variant: "clean", seed }).truth.changeId !== null;
    for (const variant of VARIANTS) {
      // when no change caused the fault, "blind" would repeat "decoys"
      if (variant === "blind" && !recorded) continue;
      const exp = runExperiment({ fault: f.kind, target, variant, seed });
      const base = { fault: f.kind, target, variant, seed };
      const inv = exp.incident ? await investigate(exp, agent) : null;
      const row: Row = { ...base, impact: !!exp.incident, diagnosis: inv?.diagnosis ?? null, score: inv?.score ?? null, ...(inv?.error ? { error: inv.error } : {}) };
      if (inv) { usage.input += inv.usage.input; usage.output += inv.usage.output; }
      rows.push(row); onRow(row);
    }
  }
  const scored = rows.filter((r) => r.impact);
  return { agent, noImpact: rows.length - scored.length, failed: scored.filter((r) => r.error).length, overall: summarise(scored), byFault: groupBy(scored, (r) => r.fault), byVariant: groupBy(scored, (r) => r.variant), usage, rows };
}

const p = (x: number) => `${Math.round(x * 100)}%`;
export function toMarkdown(r: Report): string {
  const line = (n: string, s: Summary) => `| ${n} | ${s.cases} | ${s.points.toFixed(0)} | ${p(s.solved)} | ${p(s.service)} | ${p(s.kind)} | ${p(s.blamedInnocent)} | ${s.brier.toFixed(2)} |`;
  return [
    `## ${r.agent}`, "", "| Group | Cases | Points | Solved | Service | Kind | Innocent blamed | Brier |", "|---|---|---|---|---|---|---|---|",
    line("**all**", r.overall), ...Object.entries(r.byVariant).map(([k, s]) => line(`variant: ${k}`, s)), ...Object.entries(r.byFault).map(([k, s]) => line(k, s)),
    "", `${r.noImpact} runs raised no alert and are not scored. ${r.failed} investigations failed and count as zero.`,
    ...(r.usage.input ? [`Tokens: ${r.usage.input.toLocaleString("en")} in, ${r.usage.output.toLocaleString("en")} out.`] : []), "",
  ].join("\n");
}
