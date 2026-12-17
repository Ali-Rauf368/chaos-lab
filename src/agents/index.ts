import type { Diagnosis, Toolbox } from "../tools.ts";
import type { Incident } from "../experiment.ts";
import { loudest } from "./loudest.ts";
import { tracer } from "./tracer.ts";
import { claude } from "./claude.ts";

export interface Step { tool?: string; input?: unknown; note: string }
export interface AgentContext { tools: Toolbox; incident: Incident; step(s: Step): void; usage: { input: number; output: number } }
export type Agent = (ctx: AgentContext) => Promise<Diagnosis>;

export const AGENTS: Record<string, { about: string; run: Agent }> = {
  loudest: { about: "Baseline: blames the service with the worst symptoms and its latest change", run: loudest },
  tracer: { about: "Rules: compares what callers see with what dependencies report", run: tracer },
  claude: { about: "Claude with the same tools (needs Anthropic credentials)", run: claude },
};
