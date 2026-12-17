import { Rng } from "./rng.ts";
import { ENTRY, healthySystem, svc, type Edge, type Service, type System } from "./system.ts";

/** Discrete-event simulation in virtual time. Faults only change parameters; every symptom emerges from here. */

export const BUCKET_MS = 5000;
export const POOL_WAIT_MS = 1000;

export interface Span { id: number; parent: number | null; service: string; start: number; end: number; selfMs: number; queueMs: number; error: string | null }
export interface LogLine { t: number; service: string; level: "warn" | "error"; message: string }
export interface ServiceMetrics { rps: number[]; error_rate: number[]; p50_ms: number[]; p95_ms: number[]; self_p50_ms: number[]; queue_p95_ms: number[]; utilization: number[]; workers: number[] }
export interface EdgeMetrics { calls_per_s: number[]; error_rate: number[]; p50_ms: number[]; p95_ms: number[]; call_p50_ms: number[]; timeouts_per_s: number[]; pool_wait_p95_ms: number[]; cache_hit_rate: number[] }
export interface Telemetry {
  bucketMs: number;
  services: Record<string, ServiceMetrics>;
  edges: { from: string; to: string; metrics: EdgeMetrics }[];
  logs: LogLine[];
  traces: Span[][];
}

type Done = (error: string | null) => void;
interface Job { arrived: number; done: Done; trace: Span[] | null; parent: number | null }

class Samples {
  n = 0; errors = 0; timeouts = 0; hits = 0; lookups = 0; busy = 0;
  total: number[] = []; self: number[] = []; wait: number[] = [];
}
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  xs.sort((a, b) => a - b);
  return Math.round(xs[Math.min(xs.length - 1, Math.floor(xs.length * p))]! * 10) / 10;
};
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Binary min-heap on (time, insertion order), so simultaneous events run in a fixed order. */
class Agenda {
  private h: { t: number; n: number; f: () => void }[] = [];
  private n = 0;
  private less(a: number, b: number) { const x = this.h[a]!, y = this.h[b]!; return x.t < y.t || (x.t === y.t && x.n < y.n); }
  private swap(a: number, b: number) { const x = this.h[a]!; this.h[a] = this.h[b]!; this.h[b] = x; }
  push(t: number, f: () => void) {
    this.h.push({ t, n: this.n++, f });
    for (let i = this.h.length - 1; i > 0;) { const p = (i - 1) >> 1; if (!this.less(i, p)) break; this.swap(i, p); i = p; }
  }
  pop() {
    const top = this.h[0];
    const last = this.h.pop();
    if (top && last && this.h.length) {
      this.h[0] = last;
      for (let i = 0; ;) {
        let m = i; const l = 2 * i + 1, r = l + 1;
        if (l < this.h.length && this.less(l, m)) m = l;
        if (r < this.h.length && this.less(r, m)) m = r;
        if (m === i) break;
        this.swap(i, m); i = m;
      }
    }
    return top;
  }
}

class Pool {
  inUse = 0;
  waiting: { go: () => void; dead: boolean }[] = [];
}

export interface SimOptions { seed: number; durationMs: number; faultAt?: number; apply?: (sys: System) => void }

export function simulate({ seed, durationMs, faultAt, apply }: SimOptions): Telemetry {
  const rng = new Rng(seed);
  const sys = healthySystem();
  const agenda = new Agenda();
  const buckets = Math.ceil(durationMs / BUCKET_MS);
  let now = 0, spanId = 0;
  const at = (delay: number, f: () => void) => agenda.push(now + delay, f);
  const bucket = () => Math.min(buckets - 1, Math.floor(now / BUCKET_MS));

  const stats = new Map<string, Samples[]>();
  const statOf = (key: string) => {
    let s = stats.get(key);
    if (!s) stats.set(key, (s = Array.from({ length: buckets }, () => new Samples())));
    return s[bucket()]!;
  };
  const logs: LogLine[] = [], traces: Span[][] = [];
  const log = (service: string, level: LogLine["level"], message: string) => logs.push({ t: Math.round(now), service, level, message });

  const state = new Map([...sys.services.keys()].map((n) => [n, { active: 0, queue: [] as Job[] }]));
  const pools = new Map<string, Pool>();
  const poolOf = (key: string) => { let p = pools.get(key); if (!p) pools.set(key, (p = new Pool())); return p; };
  const workerSeries = new Map<string, number[]>([...sys.services.keys()].map((n) => [n, []]));

  function receive(name: string, job: Job) {
    const s = svc(sys, name), st = state.get(name)!;
    if (st.active < s.workers) return begin(s, job);
    if (st.queue.length < s.queueLimit) { st.queue.push(job); return; }
    const m = statOf(name);
    m.n++; m.errors++; m.total.push(0);
    if (!s.external) log(name, "error", `request rejected: queue full (${s.queueLimit} waiting)`);
    job.trace?.push({ id: spanId++, parent: job.parent, service: name, start: now, end: now, selfMs: 0, queueMs: 0, error: "503 queue full" });
    job.done("503 overloaded");
  }

  function begin(s: Service, job: Job) {
    const st = state.get(s.name)!;
    st.active++;
    const started = now, queued = now - job.arrived, id = spanId++;
    const work = rng.latency(s.workMs);
    const finish = (error: string | null) => {
      st.active--;
      const m = statOf(s.name);
      m.n++; if (error) m.errors++;
      m.total.push(now - job.arrived); m.self.push(work); m.wait.push(queued);
      // spread busy time over the buckets it covers
      for (let b = Math.floor(started / BUCKET_MS); b <= bucket(); b++) {
        stats.get(s.name)![b]!.busy += Math.max(0, Math.min(now, (b + 1) * BUCKET_MS) - Math.max(started, b * BUCKET_MS));
      }
      if (!s.external) job.trace?.push({ id, parent: job.parent, service: s.name, start: job.arrived, end: now, selfMs: work, queueMs: queued, error });
      const next = st.active < s.workers ? st.queue.shift() : undefined;
      if (next) begin(s, next);
      job.done(error);
    };
    at(work, () => {
      if (rng.chance(s.errorRate)) {
        if (!s.external) log(s.name, "error", `TypeError: cannot read properties of undefined at handler (request ${rng.int(1e4, 1e5)})`);
        return finish("500 internal error");
      }
      const calls = s.route === "all" ? s.calls.filter((c) => rng.chance(c.share)) : s.calls.length ? [route(s.calls)] : [];
      const step = (i: number) => {
        const c = calls[i];
        if (!c) return finish(null);
        call(s, c, job.trace, id, (err) => (err ? finish(`502 ${c.to}: ${err}`.slice(0, 120)) : step(i + 1)));
      };
      step(0);
    });
  }

  function route(calls: Edge[]): Edge {
    let x = rng.next();
    for (const c of calls) if ((x -= c.share) < 0) return c;
    return calls.at(-1)!;
  }

  function call(from: Service, e: Edge, trace: Span[] | null, parent: number, done: Done, attempt = 0) {
    const key = `${from.name}>${e.to}`;
    if (attempt === 0) {
      const m = statOf(key); m.lookups++;
      if (e.cacheHit > 0 && rng.chance(e.cacheHit)) { m.hits++; return done(null); }
    }
    const pool = poolOf(key), asked = now;
    const release = () => {
      pool.inUse--;
      while (pool.waiting.length && pool.inUse < e.pool) { const w = pool.waiting.shift()!; if (!w.dead) { w.go(); } }
    };
    let connected: number | null = null;
    const settle = (error: string | null, timeout = false) => {
      const m = statOf(key);
      if (connected !== null) m.self.push(now - connected);
      m.n++; m.total.push(now - asked);
      if (error) m.errors++;
      if (timeout) m.timeouts++;
      if (error && attempt < e.retries) at(rng.between(10, 40), () => call(from, e, trace, parent, done, attempt + 1));
      else done(error);
    };
    const go = () => {
      pool.inUse++;
      connected = now;
      statOf(key).wait.push(now - asked);
      let open = true;
      // a caller that gives up frees its connection, but the dependency keeps working on the request
      at(e.timeoutMs, () => {
        if (!open) return;
        open = false; release();
        log(from.name, "error", `timeout: ${e.to} did not answer within ${e.timeoutMs} ms (attempt ${attempt + 1}/${e.retries + 1})`);
        settle("timeout", true);
      });
      at(e.networkMs / 2, () => receive(e.to, {
        arrived: now, trace, parent,
        done: (err) => at(e.networkMs / 2, () => { if (open) { open = false; release(); settle(err); } }),
      }));
    };
    if (pool.inUse < e.pool) return go();
    const waiter = { dead: false, go };
    pool.waiting.push(waiter);
    let granted = false;
    waiter.go = () => { granted = true; go(); };
    at(POOL_WAIT_MS, () => {
      if (granted) return;
      waiter.dead = true;
      statOf(key).wait.push(POOL_WAIT_MS);
      log(from.name, "error", `could not get a connection to ${e.to} within ${POOL_WAIT_MS} ms (${pool.inUse} in use)`);
      settle("no free connection");
    });
  }

  const arrival = () => {
    const trace: Span[] | null = rng.chance(0.04) ? [] : null;
    receive(ENTRY, { arrived: now, trace, parent: null, done: () => { if (trace) traces.push(trace); } });
    at(rng.exp(1000 / sys.rps), arrival);
  };
  const tick = () => {
    for (const [n, xs] of workerSeries) { statOf(n); xs.push(svc(sys, n).workers); }
    at(BUCKET_MS, tick);
  };
  const NOISE = ["slow garbage collection pause: {n} ms", "deprecated header x-client-v1 seen {n} times", "connection reset by peer, client {n}", "config reload took {n} ms"];
  const chatter = () => {
    const names = [...sys.services.values()].filter((s) => !s.external).map((s) => s.name);
    log(rng.pick(names), "warn", rng.pick(NOISE).replace("{n}", String(rng.int(20, 400))));
    at(rng.exp(2500), chatter);
  };
  at(0, tick); at(0, arrival); at(0, chatter);
  if (faultAt !== undefined && apply) at(faultAt, () => apply(sys));

  for (let e = agenda.pop(); e && e.t < durationMs; e = agenda.pop()) { now = e.t; e.f(); }

  const secs = BUCKET_MS / 1000;
  const series = (key: string, f: (s: Samples, i: number) => number) => (stats.get(key) ?? Array.from({ length: buckets }, () => new Samples())).map((s, i) => r4(f(s, i)));
  const observed = [...sys.services.values()].filter((s) => !s.external);
  return {
    bucketMs: BUCKET_MS, logs, traces,
    services: Object.fromEntries(observed.map((s) => {
      const w = workerSeries.get(s.name)!;
      return [s.name, {
        rps: series(s.name, (x) => x.n / secs), error_rate: series(s.name, (x) => (x.n ? x.errors / x.n : 0)),
        p50_ms: series(s.name, (x) => pct(x.total, 0.5)), p95_ms: series(s.name, (x) => pct(x.total, 0.95)),
        self_p50_ms: series(s.name, (x) => pct(x.self, 0.5)), queue_p95_ms: series(s.name, (x) => pct(x.wait, 0.95)),
        utilization: series(s.name, (x, i) => Math.min(1, x.busy / (BUCKET_MS * w[i]!))), workers: w,
      }];
    })),
    edges: observed.flatMap((s) => s.calls.map((c) => {
      const k = `${s.name}>${c.to}`;
      return { from: s.name, to: c.to, metrics: {
        calls_per_s: series(k, (x) => x.n / secs), error_rate: series(k, (x) => (x.n ? x.errors / x.n : 0)),
        p50_ms: series(k, (x) => pct(x.total, 0.5)), p95_ms: series(k, (x) => pct(x.total, 0.95)),
        call_p50_ms: series(k, (x) => pct(x.self, 0.5)), timeouts_per_s: series(k, (x) => x.timeouts / secs), pool_wait_p95_ms: series(k, (x) => pct(x.wait, 0.95)),
        cache_hit_rate: series(k, (x) => (x.lookups ? x.hits / x.lookups : 0)),
      } };
    })),
  };
}
