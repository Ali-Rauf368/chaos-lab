import { DECOYS, faultOf, type Change, type FaultKind } from "./faults.ts";
import { simulate, type Telemetry } from "./engine.ts";
import { Rng } from "./rng.ts";

export const VARIANTS = ["clean", "decoys", "blind"] as const;
/** clean: only the real change is listed. decoys: harmless changes too. blind: decoys, and the real change went unrecorded. */
export type Variant = (typeof VARIANTS)[number];

export interface Alert { t: number; service: string; title: string }
/** Everything an investigator may see. */
export interface Incident { id: string; durationMs: number; alert: Alert; changes: Change[]; telemetry: Telemetry }
/** The sealed answer. Never hand this to an agent. */
export interface Truth { kind: FaultKind; services: string[]; changeId: string | null; summary: string; faultAt: number }
export interface Experiment { fault: FaultKind; target: string; variant: Variant; seed: number; incident: Incident | null; truth: Truth }

export const DURATION_MS = 240_000;
const USER_FACING = ["gateway", "catalog", "checkout", "identity"];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? 0;

/** Pages when a user-facing service breaks its objective for two windows in a row. */
export function findAlert(t: Telemetry): Alert | null {
  const n = t.services["gateway"]!.rps.length;
  // the last window is cut short by the end of the run
  for (let i = 7; i < n - 1; i++) {
    for (const name of USER_FACING) {
      const m = t.services[name]!;
      const limit = Math.max(150, 2.2 * median(m.p95_ms.slice(1, 7)));
      const errors = (j: number) => m.error_rate[j]! > 0.05, slow = (j: number) => m.p95_ms[j]! > limit;
      if (errors(i) && errors(i - 1)) return { t: (i + 1) * t.bucketMs, service: name, title: `${name}: ${Math.round(m.error_rate[i]! * 100)}% of requests are failing` };
      if (slow(i) && slow(i - 1)) return { t: (i + 1) * t.bucketMs, service: name, title: `${name}: p95 latency is ${Math.round(m.p95_ms[i]!)} ms (limit ${Math.round(limit)} ms)` };
    }
  }
  return null;
}

/** Variants share the same traffic, so the last few simulations are kept. Callers must not modify telemetry. */
const recent = new Map<string, Telemetry>();
function telemetryFor(key: string, run: () => Telemetry): Telemetry {
  const t = recent.get(key) ?? run();
  recent.delete(key); recent.set(key, t);
  if (recent.size > 4) recent.delete(recent.keys().next().value!);
  return t;
}

export function runExperiment(o: { fault: string; target?: string; variant?: Variant; seed: number }): Experiment {
  const fault = faultOf(o.fault), variant = o.variant ?? "decoys";
  const rng = new Rng(o.seed * 7919 + 13);
  // picked from its own source, so naming the same target explicitly gives the same run
  const target = o.target ?? new Rng(o.seed).pick(fault.targets);
  if (!fault.targets.includes(target)) throw new Error(`${fault.kind} cannot target "${target}"; choose one of ${fault.targets.join(", ")}`);
  const inj = fault.inject(target, rng);
  const faultAt = Math.round(rng.between(95_000, 125_000));
  const telemetry = telemetryFor(`${fault.kind}|${target}|${o.seed}`, () => simulate({ seed: o.seed, durationMs: DURATION_MS, faultAt, apply: inj.apply }));

  const AUTHORS = ["mira", "jonas", "sam", "lena", "tariq"];
  const id = () => Array.from({ length: 7 }, () => rng.pick([..."0123456789abcdef"])).join("");
  const changes: Change[] = [];
  let changeId: string | null = null;
  if (inj.change && variant !== "blind") {
    changeId = id();
    changes.push({ ...inj.change, id: changeId, author: rng.pick(AUTHORS), t: faultAt - rng.int(500, 3000) });
  }
  if (variant !== "clean") {
    const left = [...DECOYS];
    for (let i = 0; i < 3; i++) {
      const [d] = left.splice(rng.int(0, left.length - 1), 1);
      // the first lands right before the fault, the others at any earlier time
      changes.push({ ...d!, id: id(), author: rng.pick(AUTHORS), t: i === 0 ? faultAt - rng.int(3000, 15_000) : rng.int(5000, faultAt) });
    }
  }
  changes.sort((a, b) => a.t - b.t);
  const alert = findAlert(telemetry);
  return {
    fault: fault.kind, target, variant, seed: o.seed,
    incident: alert && { id: `INC-${o.seed}`, durationMs: DURATION_MS, alert, changes, telemetry },
    truth: { kind: fault.kind, services: inj.services, changeId, summary: inj.summary, faultAt },
  };
}
