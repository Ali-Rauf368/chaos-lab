import type { FaultKind } from "../faults.ts";
import type { Agent } from "./index.ts";

interface Suspect { service: string; kind: FaultKind; weight: number; why: string }

/**
 * Rule-based investigator. Symptoms travel up the call graph, so it looks for signals that can only come
 * from the origin: a service's own work, its own exceptions, or a gap between the two ends of a call.
 */
export const tracer: Agent = async ({ tools, step }) => {
  const services = tools.serviceHealth(), edges = tools.dependencyHealth(), logs = tools.logs();
  const byName = new Map(services.map((s) => [s.service, s]));
  step({ tool: "service_health", note: `Compared ${services.length} services before and after the alert` });
  const suspects: Suspect[] = [];
  const add = (service: string, kind: FaultKind, weight: number, why: string) => suspects.push({ service, kind, weight, why });
  const ms = (x: number) => `${Math.round(x)} ms`;

  const entry = byName.get("gateway")!;
  if (entry.rps.after > 1.6 * entry.rps.before) add("gateway", "traffic_surge", 0.95, `incoming traffic went from ${Math.round(entry.rps.before)} to ${Math.round(entry.rps.after)} requests/s`);
  for (const s of services) {
    if (s.workers.after < 0.8 * s.workers.before) add(s.service, "capacity_loss", 0.94, `workers fell from ${s.workers.before} to ${Math.round(s.workers.after)}`);
    else if (s.self_p50_ms.after > 3 * s.self_p50_ms.before + 20) add(s.service, "slow_code", 0.9, `its own work went from ${ms(s.self_p50_ms.before)} to ${ms(s.self_p50_ms.after)}`);
    const crashes = logs.find((l) => l.service === s.service && l.example.startsWith("TypeError"));
    if (crashes && crashes.after_alert > 60) add(s.service, "error_bug", 0.92, `${crashes.after_alert} exceptions of its own after the alert`);
  }
  for (const e of edges) {
    const callee = byName.get(e.to);
    const link = `${e.from} → ${e.to}`;
    if (e.cache_hit_rate.before > 0.3 && e.cache_hit_rate.after < 0.5 * e.cache_hit_rate.before) add(e.from, "cache_off", 0.93, `cache hits on ${link} fell from ${Math.round(e.cache_hit_rate.before * 100)}% to ${Math.round(e.cache_hit_rate.after * 100)}%`);
    const calleeSlower = callee ? callee.p50_ms.after - callee.p50_ms.before : 0;
    if (e.pool_wait_p95_ms.after > 100 && e.pool_wait_p95_ms.before < 20 && e.call_p50_ms.after < 1.5 * e.call_p50_ms.before) add(e.from, "pool_shrink", 0.88, `calls on ${link} wait ${ms(e.pool_wait_p95_ms.after)} for a connection while ${e.to} looks normal`);
    if (e.timeouts_per_s.after > 1) {
      if (e.p95_ms.after < e.p95_ms.before) add(e.from, "timeout_cut", 0.9, `calls on ${link} now give up after ${ms(e.p95_ms.after)}, but ${e.to} always needed up to ${ms(e.p95_ms.before)}`);
    }
    const gap = callee ? e.call_p50_ms.after - e.call_p50_ms.before - Math.max(0, calleeSlower) : 0;
    if (callee && gap > 100) add(e.from, "network_latency", 0.8, `${link} got ${ms(gap)} slower for the caller only`);
    if (!callee && e.call_p50_ms.after > 3 * e.call_p50_ms.before) add(e.to, "dependency_slow", 0.89, `${e.to} went from ${ms(e.call_p50_ms.before)} to ${ms(e.call_p50_ms.after)}`);
  }
  step({ tool: "dependency_health", note: suspects.length ? suspects.map((s) => `${s.service}: ${s.why}`).join("; ") : "No clear origin in the metrics" });
  suspects.sort((a, b) => b.weight - a.weight);
  const top = suspects[0] ?? { service: "gateway", kind: "traffic_surge" as const, weight: 0.1, why: "no signal stood out" };

  const needs: Partial<Record<FaultKind, "code" | "config">> = { slow_code: "code", error_bug: "code", pool_shrink: "config", timeout_cut: "config", cache_off: "config" };
  const change = needs[top.kind] && tools.changes().filter((c) => c.service === top.service && c.type === needs[top.kind] && c.seconds_before_alert < 120).at(-1);
  step({ tool: "list_changes", note: change ? `"${change.message}" on ${change.service} fits` : "No listed change explains this" });
  return { service: top.service, kind: top.kind, changeId: change ? change.id : null, confidence: top.weight, reasoning: `${top.service}: ${top.why}.` };
};
