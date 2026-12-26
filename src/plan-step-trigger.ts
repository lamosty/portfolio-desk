import type { BookPlanStep } from "./agreement-types";

type Trigger = { kind: "washout" | "level"; ideaId?: string; symbol?: string };

/** Results checks belong to results-prep. A breadth washout has no idea or
 * symbol identity, so only an explicit washout condition can join it. */
export function matchingWaitingSteps(steps: BookPlanStep[], trigger: Trigger): BookPlanStep[] {
  const waiting = steps.filter(s => s.state === "waiting" && !/\b(results?|earnings)\b/i.test(`${s.title} ${s.condition}`));
  if (trigger.kind === "washout") return waiting.filter(s => /\bwashout\b/i.test(`${s.title} ${s.condition}`));
  const linked = trigger.ideaId ? waiting.filter(s => s.ideaId === trigger.ideaId) : [];
  return linked.length ? linked : waiting.filter(s => !!trigger.symbol && s.symbol === trigger.symbol);
}

export function waitingStepDescription(step: BookPlanStep) {
  return `${step.title} (${step.symbol ?? "symbol unavailable"}; ${step.sizePctNav === undefined ? "size unavailable" : `${step.sizePctNav}% of the portfolio`})`;
}

export function levelStepCheckBlock(steps: BookPlanStep[], trigger: string) {
  if (!steps.length) return "";
  return `Waiting Book steps:\n${steps.map(waitingStepDescription).join("\n")}\nTrigger: ${trigger}\nStart a check pair before answering the owner.\n\n`;
}
