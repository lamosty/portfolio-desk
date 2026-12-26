import { isIntent, originOf, resolveIdeaFamilies, type Idea } from "./store";
import { callKind, indexFund, isDeskCall, isOptionIdea, nyDate, recordKind } from "./grade";
import { addDays } from "./mirror";

/** Shared read-only membership: retain ending windows until the benchmark close exists. */
export function openIdeaMembership(ideas: Idea[], today: string, benchmarkThrough?: string, include: (idea: Idea) => boolean = () => true) {
  const latestIdeas = new Map<string, Idea>();
  for (const [root, { head, cancelled }] of resolveIdeaFamilies(ideas)) {
    if (!cancelled) latestIdeas.set(root, head);
  }
  const openIdeas = new Set([...latestIdeas.values()].filter(idea => {
    const end = isOptionIdea(idea) && idea.expiry ? idea.expiry : idea.watchIdentity?.horizonEnd ?? addDays(nyDate(idea.createdAt), idea.horizonDays);
    return include(idea) && !isIntent(idea) && !idea.marketWatch && (!(end < today && benchmarkThrough && benchmarkThrough >= end)
      || idea.orderIntent?.state === "open" && today <= addDays(idea.orderIntent.validUntil, 1));
  }).map(idea => idea.symbol.trim().toUpperCase()));
  return { latestIdeas, openIdeas };
}

/** A ceiling on the desk's own "buy only when" calls, so each one is worth watching. */
export const MAX_OPEN_WAITS = 5;
/** The date a wait is for: its event, else the first day it may buy, else its last day. A wait
 * logged without any of them gets ten days, so it can't stay open by naming nothing. */
const waitDate = (i: Idea) => i.catalystDate ?? i.entryNotBefore ?? i.fillBy ?? addDays(nyDate(i.createdAt), 10);

/** The desk's own "buy only when" calls still open on `today` (a New York date), oldest first. One
 * closes when it is withdrawn or bought, when the desk makes a newer call on the company, or a week
 * after its date. Owner picks, agreed plans, plan steps, wild tickets and index or standing-plan
 * funds are not the desk's waits. Journal order decides what is newer. */
export function openWaits(ideas: Idea[], today: string, dataDir?: string): { idea: Idea; date: string }[] {
  const order = new Map(ideas.map((i, n) => [i.id, n])), newest = new Map<string, number>();
  const key = (i: Idea) => i.symbol.trim().toUpperCase(), at = (i: Idea) => order.get(i.id) ?? -1;
  const heads = [...resolveIdeaFamilies(ideas).values()].flatMap(f => f.cancelled ? [] : [f.head]).filter(i => !i.marketWatch && !isIntent(i));
  // Every record, not only the open heads: withdrawing a newer call must not reopen the one it replaced.
  for (const i of ideas) {
    const kind = callKind(i), bought = originOf(i) === "owner" && ["buy", "add"].includes(kind);
    if (!i.marketWatch && !isIntent(i) && !["withdrawn", "other"].includes(kind) && (isDeskCall(i) || bought)) newest.set(key(i), Math.max(newest.get(key(i)) ?? -1, at(i)));
  }
  return heads.filter(i => callKind(i) === "buy_when" && isDeskCall(i) && recordKind(i) === "buy_when" && i.bucket !== "wild"
    && !i.watchIdentity?.agreement && !i.entryConditionConfirmedAt && !indexFund(i.symbol, dataDir) && at(i) === newest.get(key(i)) && today <= addDays(waitDate(i), 7))
    .sort((a, b) => at(a) - at(b)).map(idea => ({ idea, date: waitDate(idea) }));
}
