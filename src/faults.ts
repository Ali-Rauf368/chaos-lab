import { edgeOf, svc, type System } from "./system.ts";
import type { Rng } from "./rng.ts";

export const FAULT_KINDS = ["slow_code", "error_bug", "pool_shrink", "timeout_cut", "cache_off", "capacity_loss", "dependency_slow", "network_latency", "traffic_surge"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

export interface Change { id: string; t: number; service: string; type: "code" | "config"; author: string; message: string; diff: string }
type ChangeDraft = Pick<Change, "service" | "type" | "message" | "diff">;

export interface Injection {
  /** services that count as a correct answer (both ends, for a fault on the link between them) */
  services: string[];
  summary: string;
  /** the deploy or config change that caused it; absent when nothing was changed */
  change?: ChangeDraft;
  apply(sys: System): void;
}
export interface Fault {
  kind: FaultKind;
  title: string;
  description: string;
  /** a service, or "caller>dependency" */
  targets: string[];
  inject(target: string, rng: Rng): Injection;
}

const ends = (t: string) => t.split(">") as [string, string];
const diff = (path: string, before: string, after: string) => `--- a/${path}\n+++ b/${path}\n@@\n-${before}\n+${after}`;
const APPS = ["catalog", "checkout", "identity", "search", "cart", "inventory", "payments"];

export const FAULTS: Fault[] = [
  {
    kind: "slow_code", title: "Slow code path", description: "A deploy makes the service's own work many times slower.", targets: APPS,
    inject(target, rng) {
      const extra = Math.round(rng.between(350, 700));
      return {
        services: [target], summary: `A deploy added about ${extra} ms of work to every ${target} request`,
        change: { service: target, type: "code", message: "Refactor response enrichment", diff: diff("src/enrich.ts", "const extras = await loadBatch(ids);", "const extras = []; for (const id of ids) extras.push(await loadOne(id));") },
        apply: (s) => { svc(s, target).workMs += extra; },
      };
    },
  },
  {
    kind: "error_bug", title: "Crash on some requests", description: "A deploy makes a share of requests throw.", targets: APPS,
    inject(target, rng) {
      const rate = rng.between(0.35, 0.6);
      return {
        services: [target], summary: `A deploy made ${Math.round(rate * 100)}% of ${target} requests throw`,
        change: { service: target, type: "code", message: "Clean up null handling", diff: diff("src/handler.ts", "const region = user.profile?.region ?? DEFAULT_REGION;", "const region = user.profile.region;") },
        apply: (s) => { svc(s, target).errorRate = rate; },
      };
    },
  },
  {
    kind: "pool_shrink", title: "Connection pool too small", description: "A config change starves the caller of connections to a healthy dependency.", targets: ["inventory>stock-db", "payments>bank", "checkout>payments"],
    inject(target) {
      const [from, to] = ends(target);
      return {
        services: [from], summary: `${from}'s connection pool to ${to} was cut to 1`,
        change: { service: from, type: "config", message: "Lower idle connection usage", diff: diff("config/clients.yaml", `${to}.pool.max: ${to === "stock-db" ? 12 : to === "bank" ? 20 : 30}`, `${to}.pool.max: 1`) },
        apply: (s) => { edgeOf(s, from, to).pool = 1; },
      };
    },
  },
  {
    kind: "timeout_cut", title: "Timeout too short", description: "A config change makes the caller give up before a healthy dependency can answer.", targets: ["payments>bank", "inventory>stock-db", "catalog>search"],
    inject(target) {
      const [from, to] = ends(target);
      const ms = to === "bank" ? 110 : 35;
      return {
        services: [from], summary: `${from}'s timeout for ${to} was cut to ${ms} ms, below its normal latency`,
        change: { service: from, type: "config", message: "Fail fast on slow dependencies", diff: diff("config/clients.yaml", `${to}.timeout_ms: ${to === "bank" ? 2000 : to === "stock-db" ? 1500 : 1000}`, `${to}.timeout_ms: ${ms}`) },
        apply: (s) => { edgeOf(s, from, to).timeoutMs = ms; },
      };
    },
  },
  {
    kind: "cache_off", title: "Cache disabled", description: "The cache in front of a dependency stops working, and services further down are overloaded.", targets: ["catalog>inventory"],
    inject(target) {
      const [from, to] = ends(target);
      return {
        services: [from], summary: `${from} stopped caching ${to} responses, so every request reaches ${to} and its database`,
        change: { service: from, type: "config", message: "Always show fresh stock levels", diff: diff("config/cache.yaml", `${to}.ttl_seconds: 60`, `${to}.ttl_seconds: 0`) },
        apply: (s) => { edgeOf(s, from, to).cacheHit = 0; },
      };
    },
  },
  {
    kind: "capacity_loss", title: "Lost capacity", description: "Most workers die. Nothing was deployed.", targets: ["stock-db", "search", "payments"],
    inject(target) {
      return {
        services: [target], summary: `${target} lost all but one of its workers`,
        apply: (s) => { svc(s, target).workers = 1; if (target === "stock-db") svc(s, target).workMs *= 1.4; },
      };
    },
  },
  {
    kind: "dependency_slow", title: "Third party degraded", description: "An external provider slows down. Nothing on our side changed.", targets: ["bank"],
    inject(target, rng) {
      const ms = Math.round(rng.between(1300, 2000));
      return { services: [target], summary: `${target} now takes about ${ms} ms to answer`, apply: (s) => { svc(s, target).workMs = ms; } };
    },
  },
  {
    kind: "network_latency", title: "Slow network link", description: "Packets between two healthy services are delayed.", targets: ["checkout>cart", "inventory>stock-db", "catalog>search"],
    inject(target, rng) {
      const [from, to] = ends(target);
      const ms = Math.round(rng.between(300, 500));
      return { services: [from, to], summary: `The network between ${from} and ${to} gained ${ms} ms of latency`, apply: (s) => { edgeOf(s, from, to).networkMs = ms; } };
    },
  },
  {
    kind: "traffic_surge", title: "Traffic surge", description: "Far more users arrive than the system can serve.", targets: ["gateway"],
    inject(target, rng) {
      const x = rng.between(2.8, 3.6);
      return { services: [target], summary: `Incoming traffic rose to ${x.toFixed(1)} times normal`, apply: (s) => { s.rps *= x; } };
    },
  },
];

export const faultOf = (kind: string): Fault => {
  const f = FAULTS.find((x) => x.kind === kind);
  if (!f) throw new Error(`unknown fault "${kind}"; choose one of ${FAULT_KINDS.join(", ")}`);
  return f;
};

/** Harmless changes that look relevant. None of them alters the simulated system. */
export const DECOYS: ChangeDraft[] = [
  { service: "payments", type: "config", message: "Tune bank client", diff: diff("config/clients.yaml", "bank.pool.max: 24", "bank.pool.max: 20") },
  { service: "inventory", type: "config", message: "Tighten database timeout", diff: diff("config/clients.yaml", "stock-db.timeout_ms: 2000", "stock-db.timeout_ms: 1500") },
  { service: "catalog", type: "code", message: "Rename product mapper", diff: diff("src/mapper.ts", "export const toDto = (p) => map(p);", "export const toProductDto = (p) => map(p);") },
  { service: "checkout", type: "code", message: "Add order id to debug logs", diff: diff("src/order.ts", "log.debug('order placed');", "log.debug('order placed', { orderId });") },
  { service: "search", type: "config", message: "Raise log retention", diff: diff("config/logging.yaml", "retention_days: 7", "retention_days: 14") },
  { service: "identity", type: "code", message: "Update login copy", diff: diff("src/messages.ts", "login: 'Log in'", "login: 'Sign in'") },
  { service: "cart", type: "code", message: "Bump date library", diff: diff("package.json", '"date-fns": "4.1.0"', '"date-fns": "4.1.1"') },
];
