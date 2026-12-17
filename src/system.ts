/** The demo shop. All numbers here are the healthy configuration; faults change a copy of it. */
export interface Edge {
  to: string;
  /** chance that a request makes this call; for `route: "one"` services, the share of traffic */
  share: number;
  timeoutMs: number;
  retries: number;
  /** connections to the dependency; callers wait up to 1 s for a free one */
  pool: number;
  /** share of calls answered from the caller's local cache */
  cacheHit: number;
  networkMs: number;
}
export interface Service {
  name: string;
  /** requests handled at once; a worker stays busy while it waits for dependencies */
  workers: number;
  queueLimit: number;
  /** median time of the service's own work */
  workMs: number;
  errorRate: number;
  /** third party: we only see it through its callers */
  external: boolean;
  route: "all" | "one";
  calls: Edge[];
}
export interface System { rps: number; services: Map<string, Service> }

const edge = (to: string, o: Partial<Edge> = {}): Edge => ({ to, share: 1, timeoutMs: 1000, retries: 0, pool: 40, cacheHit: 0, networkMs: 1, ...o });
const service = (name: string, workers: number, workMs: number, calls: Edge[] = [], o: Partial<Service> = {}): Service =>
  ({ name, workers, workMs, queueLimit: workers * 4, errorRate: 0.0005, external: false, route: "all", calls, ...o });

export const ENTRY = "gateway";

export function healthySystem(): System {
  const list = [
    service("gateway", 300, 2, [
      edge("catalog", { share: 0.6, timeoutMs: 3000, pool: 150 }),
      edge("checkout", { share: 0.3, timeoutMs: 4000, pool: 150 }),
      edge("identity", { share: 0.1, timeoutMs: 2000, pool: 50 }),
    ], { route: "one" }),
    service("catalog", 40, 12, [edge("search", { share: 0.5, retries: 1 }), edge("inventory", { cacheHit: 0.9 })]),
    service("checkout", 50, 10, [edge("cart"), edge("inventory"), edge("payments", { timeoutMs: 2500, pool: 30 })]),
    service("identity", 6, 18),
    service("search", 4, 35),
    service("cart", 6, 8, [edge("session-cache", { timeoutMs: 300 })]),
    service("inventory", 16, 8, [edge("stock-db", { timeoutMs: 1500, retries: 1, pool: 12 })]),
    service("payments", 24, 8, [edge("bank", { timeoutMs: 2000, pool: 20 })]),
    service("stock-db", 2, 36),
    service("session-cache", 8, 1),
    service("bank", 500, 120, [], { external: true }),
  ];
  return { rps: 60, services: new Map(list.map((s) => [s.name, s])) };
}

export const svc = (sys: System, name: string): Service => {
  const s = sys.services.get(name);
  if (!s) throw new Error(`unknown service "${name}"`);
  return s;
};
export const edgeOf = (sys: System, from: string, to: string): Edge => {
  const e = svc(sys, from).calls.find((c) => c.to === to);
  if (!e) throw new Error(`no dependency ${from} → ${to}`);
  return e;
};
