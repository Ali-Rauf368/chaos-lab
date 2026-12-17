import type { Truth } from "./experiment.ts";
import type { Diagnosis } from "./tools.ts";

export interface Score { points: number; service: boolean; kind: boolean; change: boolean; blamedInnocent: boolean; solved: boolean; brier: number }

/** 40 for the place, 35 for the mechanism, 25 for the change (naming none is right when none is listed). */
export function score(d: Diagnosis, t: Truth): Score {
  const service = t.services.includes(d.service), kind = d.kind === t.kind, change = d.changeId === t.changeId;
  const solved = service && kind && change;
  return {
    points: (service ? 40 : 0) + (kind ? 35 : 0) + (change ? 25 : 0),
    service, kind, change, solved,
    blamedInnocent: d.changeId !== null && !change,
    brier: (d.confidence - (solved ? 1 : 0)) ** 2,
  };
}
