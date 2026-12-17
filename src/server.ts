import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { AGENTS } from "./agents/index.ts";
import { investigate } from "./bench.ts";
import { runExperiment, VARIANTS, type Experiment, type Variant } from "./experiment.ts";
import { FAULTS } from "./faults.ts";
import { score } from "./score.ts";
import { parseDiagnosis, Toolbox } from "./tools.ts";

const PAGE = new URL("../web/index.html", import.meta.url);
const KEEP = 50;

class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  // requiring JSON stops other websites from posting here with a plain form
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "send application/json");
  let text = "";
  for await (const chunk of req) { text += chunk; if (text.length > 20_000) throw new HttpError(413, "request too large"); }
  try {
    const x = JSON.parse(text);
    if (x && typeof x === "object" && !Array.isArray(x)) return x;
  } catch { /* reported below */ }
  throw new HttpError(400, "body must be a JSON object");
}

/** What the browser gets: the same view an agent has, never the truth. */
function publicView(id: string, exp: Experiment) {
  const inc = exp.incident;
  if (!inc) return { id, incident: null };
  const t = new Toolbox(inc);
  return { id, incident: { ...t.incident(), step_s: inc.telemetry.bucketMs / 1000, series: inc.telemetry.services, edges: inc.telemetry.edges, health: t.serviceHealth(), dependencyHealth: t.dependencyHealth(), changes: t.changes(), logs: t.logs() } };
}

export function serve(port: number): Promise<http.Server> {
  const experiments = new Map<string, Experiment>();
  const server = http.createServer(async (req, res) => {
    const json = (status: number, x: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(x)); };
    try {
      // a foreign Host header means DNS rebinding: some website is trying to reach this local server
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "")) throw new HttpError(403, "open this page through localhost");
      const path = (req.url ?? "/").split("?")[0]!;
      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:" });
        return res.end(fs.readFileSync(PAGE));
      }
      if (req.method === "GET" && path === "/api/meta") {
        return json(200, { variants: VARIANTS, faults: FAULTS.map(({ kind, title, description, targets }) => ({ kind, title, description, targets })), agents: Object.entries(AGENTS).map(([name, a]) => ({ name, about: a.about })) });
      }
      if (req.method === "POST" && path === "/api/experiments") {
        const b = await body(req);
        const mystery = !b.fault;
        if (b.variant !== undefined && !VARIANTS.includes(b.variant as Variant)) throw new HttpError(400, "unknown variant");
        if (b.seed !== undefined && !(Number.isInteger(b.seed) && (b.seed as number) >= 0)) throw new HttpError(400, "seed must be a whole number");
        let exp: Experiment | undefined;
        // a mystery always has an alert to investigate, so try again when users would not have noticed
        for (let i = 0; i < 10 && !exp?.incident; i++) {
          if (exp && !mystery) break;
          try {
            exp = runExperiment({
              fault: mystery ? FAULTS[crypto.randomInt(FAULTS.length)]!.kind : String(b.fault),
              target: !mystery && typeof b.target === "string" && b.target ? b.target : undefined,
              variant: mystery ? VARIANTS[crypto.randomInt(1, VARIANTS.length)] : (b.variant as Variant | undefined),
              seed: mystery || b.seed === undefined ? crypto.randomInt(1, 1e6) : (b.seed as number),
            });
          } catch (e) { throw new HttpError(400, (e as Error).message); }
        }
        const id = crypto.randomUUID();
        experiments.set(id, exp!);
        if (experiments.size > KEEP) experiments.delete(experiments.keys().next().value!);
        return json(201, publicView(id, exp!));
      }
      const m = /^\/api\/experiments\/([\w-]+)\/diagnose$/.exec(path);
      if (req.method === "POST" && m) {
        const exp = experiments.get(m[1]!);
        if (!exp?.incident) throw new HttpError(404, "this experiment is gone; start a new one");
        const b = await body(req);
        if (typeof b.agent === "string") {
          if (!Object.hasOwn(AGENTS, b.agent)) throw new HttpError(400, "unknown agent");
          const r = await investigate(exp, b.agent);
          return r.error ? json(502, { error: r.error, steps: r.steps }) : json(200, { ...r, truth: exp.truth });
        }
        let d;
        try { d = parseDiagnosis(b.diagnosis, exp.incident); } catch (e) { throw new HttpError(400, (e as Error).message); }
        return json(200, { diagnosis: d, score: score(d, exp.truth), steps: [], truth: exp.truth });
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      json(e instanceof HttpError ? e.status : 500, { error: e instanceof HttpError ? e.message : "internal error" });
    }
  });
  return new Promise((ok, fail) => { server.once("error", fail); server.listen(port, "127.0.0.1", () => ok(server)); });
}
