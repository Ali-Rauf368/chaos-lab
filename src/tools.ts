import type { EdgeMetrics, ServiceMetrics } from "./engine.ts";
import type { Incident } from "./experiment.ts";
import { FAULT_KINDS, type FaultKind } from "./faults.ts";

/** The investigator's view of an incident. Built from the incident alone, so it cannot leak the sealed truth. */

export interface Diagnosis { service: string; kind: FaultKind; changeId: string | null; confidence: number; reasoning: string }

const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : 0);
type Compared<T> = { [K in keyof T]: { before: number; after: number } };

export class Toolbox {
  private inc: Incident;
  private before: [number, number];
  private after: [number, number];
  constructor(inc: Incident) {
    this.inc = inc;
    const b = inc.telemetry.bucketMs, a = inc.alert.t / b;
    // "before" ends 50 s ahead of the alert, because an incident starts before it is noticed
    this.before = [1, Math.max(3, a - 10)];
    this.after = [a - 1, Math.min(a + 11, inc.durationMs / b - 1)];
  }
  private compare<T extends ServiceMetrics | EdgeMetrics>(m: T): Compared<T> {
    return Object.fromEntries(Object.entries(m).map(([k, xs]: [string, number[]]) => [k, { before: avg(xs.slice(...this.before)), after: avg(xs.slice(...this.after)) }])) as Compared<T>;
  }
  incident() {
    const { id, alert, telemetry: t } = this.inc;
    return {
      id, alert: alert.title, alert_at_s: alert.t / 1000, data_covers_s: [0, this.inc.durationMs / 1000],
      services: Object.keys(t.services), third_parties: [...new Set(t.edges.map((e) => e.to))].filter((n) => !t.services[n]),
      dependencies: t.edges.map((e) => `${e.from} → ${e.to}`),
    };
  }
  serviceHealth() { return Object.entries(this.inc.telemetry.services).map(([service, m]) => ({ service, ...this.compare(m) })); }
  dependencyHealth() { return this.inc.telemetry.edges.map((e) => ({ from: e.from, to: e.to, ...this.compare(e.metrics) })); }
  metric(service: string, metric: string, to?: string) {
    const t = this.inc.telemetry;
    const m = to ? t.edges.find((e) => e.from === service && e.to === to)?.metrics : t.services[service];
    if (!m) throw new Error(to ? `no dependency ${service} → ${to}` : `no metrics for "${service}"`);
    const xs = (m as unknown as Record<string, number[]>)[metric];
    if (!Object.hasOwn(m, metric) || !xs) throw new Error(`no metric "${metric}"; available: ${Object.keys(m).join(", ")}`);
    return { step_s: t.bucketMs / 1000, values: xs };
  }
  logs(service?: string, text?: string) {
    const groups = new Map<string, { service: string; level: string; example: string; before_alert: number; after_alert: number; first_seen_s: number }>();
    for (const l of this.inc.telemetry.logs) {
      if ((service && l.service !== service) || (text && !l.message.toLowerCase().includes(text.toLowerCase()))) continue;
      const key = `${l.service}|${l.message.replace(/\d+/g, "#")}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { service: l.service, level: l.level, example: l.message, before_alert: 0, after_alert: 0, first_seen_s: Math.round(l.t / 1000) }));
      if (l.t < this.inc.alert.t) g.before_alert++; else g.after_alert++;
    }
    return [...groups.values()].sort((a, b) => b.before_alert + b.after_alert - a.before_alert - a.after_alert).slice(0, 25);
  }
  /** changes up to the alert; an on-call engineer cannot see the future */
  changes() {
    return this.inc.changes.filter((c) => c.t <= this.inc.alert.t)
      .map((c) => ({ id: c.id, seconds_before_alert: Math.round((this.inc.alert.t - c.t) / 1000), service: c.service, type: c.type, author: c.author, message: c.message, diff: c.diff }));
  }
  traces(which: "slow" | "failed", through?: string) {
    const took = (t: { start: number; end: number }[]) => Math.max(...t.map((s) => s.end)) - Math.min(...t.map((s) => s.start));
    return this.inc.telemetry.traces
      .filter((t) => t.length && t[0]!.end > this.inc.alert.t - 15_000 && (!through || t.some((s) => s.service === through)) && (which === "slow" || t.some((s) => s.error)))
      .sort((a, b) => took(b) - took(a)).slice(0, 3)
      .map((t) => [...t].sort((a, b) => a.start - b.start).map((s) => ({ span: s.id, parent: s.parent, service: s.service, ms: Math.round(s.end - s.start), own_work_ms: Math.round(s.selfMs), queued_ms: Math.round(s.queueMs), error: s.error })));
  }
}

/** Validates an answer from a model or a person. */
export function parseDiagnosis(x: unknown, inc: Incident): Diagnosis {
  const d = (x ?? {}) as Record<string, unknown>;
  const names = new Set(inc.telemetry.edges.flatMap((e) => [e.from, e.to]));
  if (typeof d.service !== "string" || !names.has(d.service)) throw new Error(`service must be one of ${[...names].join(", ")}`);
  if (!FAULT_KINDS.includes(d.kind as FaultKind)) throw new Error(`kind must be one of ${FAULT_KINDS.join(", ")}`);
  const changeId = d.changeId === null || d.changeId === undefined || d.changeId === "" ? null : d.changeId;
  if (changeId !== null && !inc.changes.some((c) => c.id === changeId)) throw new Error("changeId must be null or the id of a listed change");
  if (typeof d.confidence !== "number" || !(d.confidence >= 0 && d.confidence <= 1)) throw new Error("confidence must be between 0 and 1");
  return { service: d.service, kind: d.kind as FaultKind, changeId: changeId as string | null, confidence: d.confidence, reasoning: typeof d.reasoning === "string" ? d.reasoning.slice(0, 4000) : "" };
}
