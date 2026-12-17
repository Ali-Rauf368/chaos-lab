import type { Agent } from "./index.ts";

/** What a rushed responder does. Any useful agent has to beat this. */
export const loudest: Agent = async ({ tools, step }) => {
  const worst = tools.serviceHealth()
    .map((s) => ({ s, badness: s.error_rate.after * 10 + s.p95_ms.after / Math.max(20, s.p95_ms.before) }))
    .sort((a, b) => b.badness - a.badness)[0]!.s;
  step({ tool: "service_health", note: `${worst.service} looks worst: ${Math.round(worst.error_rate.after * 100)}% errors, p95 ${Math.round(worst.p95_ms.after)} ms` });
  const changes = tools.changes();
  const change = changes.filter((c) => c.service === worst.service).at(-1) ?? changes.at(-1);
  step({ tool: "list_changes", note: change ? `Latest relevant change: "${change.message}" on ${change.service}` : "No changes listed" });
  return {
    service: worst.service, kind: worst.error_rate.after > 0.05 ? "error_bug" : "slow_code",
    changeId: change?.id ?? null, confidence: 0.5, reasoning: `${worst.service} has the worst symptoms.`,
  };
};
