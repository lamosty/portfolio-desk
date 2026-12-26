import { deskTimeZone } from "./config";
import type { DeskConfig } from "./config";
import { originOf, type Idea } from "./store";
import type { Graded } from "./grade";
import { sessionClock, usRegularCloseMinute } from "./data/volume";

export type WildConfig = DeskConfig["wildBets"];
export const wildMonth = (at: string) => new Date(at).toLocaleDateString("en-CA", { timeZone: deskTimeZone() }).slice(0, 7);
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** A ticket's money goes out at the first US regular session that can fill it, so one
 * logged after the close, on a weekend or a holiday counts against that session's month
 * (a pick logged on the last night of a month and bought on the next is the next month's). */
export function wildTicketMonth(at: string): string {
  return wildEntrySession(at)?.slice(0, 7) ?? wildMonth(at); // Outside the published session calendar.
}

/** The New York date of the first regular session at or after `at` that is still open. */
export function wildEntrySession(at: string): string | undefined {
  const clock = sessionClock(at), close = usRegularCloseMinute(clock.date);
  if (close !== undefined && clock.minute < close) return clock.date;
  let day = clock.date;
  for (let i = 0; i < 10; i++) {
    day = new Date(Date.parse(`${day}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
    if (usRegularCloseMinute(day) !== undefined) return day;
  }
}

export function validateWildConfig(cfg: WildConfig): void {
  if (!cfg || ![cfg.monthlyUsd, cfg.ownerUsd, cfg.deskUsd, cfg.maxTicketUsd].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0))
    throw new Error("wildBets must specify monthlyUsd, ownerUsd, deskUsd and maxTicketUsd as non-negative US dollar amounts.");
}

export function wildPremium(idea: Pick<Idea, "legs" | "contracts" | "expiry" | "action">): number {
  const leg = idea.legs?.[0], n = idea.contracts ?? 1;
  if (idea.legs?.length !== 1 || !leg || leg.action !== "buy" || !["call", "put"].includes(leg.right)
    || !Number.isFinite(leg.strike) || leg.strike <= 0 || !Number.isFinite(leg.price) || leg.price <= 0
    || !Number.isSafeInteger(n) || n < 1 || n > 100 || !idea.expiry || !/^\d{4}-\d{2}-\d{2}$/.test(idea.expiry)
    || !Number.isFinite(Date.parse(idea.expiry)) || new Date(idea.expiry).toISOString().slice(0, 10) !== idea.expiry
    || !/^(?:long[_ -](call|put)|buy(?:[_ -](call|put))?)$/i.test(idea.action.trim())
    || /call/i.test(idea.action) && leg.right !== "call" || /put/i.test(idea.action) && leg.right !== "put")
    throw new Error("The wild bucket requires one bought long call or long put with a positive premium, expiry and whole contracts from options_calc's forLogIdea; shares, spreads and short options are not allowed.");
  const premium = leg.price * 100 * n;
  if (!Number.isFinite(premium)) throw new Error("Wild ticket premium times contracts times multiplier must be a finite US dollar amount.");
  return round(premium);
}

const pending = (i: Idea) => i.pendingEntry || i.entryMin !== undefined || i.entryMax !== undefined || !!i.entryCondition && !i.entryConditionConfirmedAt;

/** Same independent decisions as option grading: reference legs spend nothing, and
 * only the first priced activation spends budget. Research amendments are not purchases. */
export function wildTickets(ideas: Idea[]): Idea[] {
  return ideas.filter(i => !i.amends && i.bucket === "wild").flatMap(root => {
    const ticket = pending(root) ? ideas.find(i => (i.rootId ?? i.amends) === root.id && !pending(i) && i.bucket === "wild") : root;
    return ticket ? [ticket] : [];
  });
}

export function wildBudget(ideas: Idea[], cfg: WildConfig, at: string) {
  validateWildConfig(cfg);
  const month = wildTicketMonth(at), tickets = wildTickets(ideas).filter(i => wildTicketMonth(i.createdAt) === month);
  const picker = (owner: boolean) => {
    const picks = tickets.filter(i => (originOf(i) === "owner") === owner);
    const budgetUsd = owner ? cfg.ownerUsd : cfg.deskUsd;
    const spentUsd = picks.reduce((n, i) => n + (i.ownerFill?.premiumUsd ?? wildPremium(i)), 0);
    return { budgetUsd: round(budgetUsd), spentUsd: round(spentUsd), leftUsd: round(budgetUsd - spentUsd) };
  };
  return { month, enabled: cfg.monthlyUsd > 0, monthlyUsd: cfg.monthlyUsd, owner: picker(true), desk: picker(false) };
}

export function wildScoreboard(ideas: Idea[], graded: Graded[], cfg: WildConfig, at: string) {
  const budget = wildBudget(ideas, cfg, at), grades = new Map(graded.map(g => [g.id, g]));
  const tickets = wildTickets(ideas);
  const picker = (owner: boolean) => {
    const picks = tickets.filter(i => (originOf(i) === "owner") === owner);
    const settled = picks.flatMap(i => {
      const g = grades.get(i.id);
      return g?.option?.status === "settled" && !g.ungraded && !g.option.modelPriced && g.option.payoffUsd !== undefined && g.option.premiumUsd !== undefined ? [g.option] : [];
    });
    const totalPremiumUsd = settled.reduce((n, o) => n + o.premiumUsd!, 0), totalPayoffUsd = settled.reduce((n, o) => n + o.payoffUsd!, 0);
    return { tickets: picks.length, graded: settled.length,
      hitRatePct: settled.length ? round(100 * settled.filter(o => o.payoffUsd! > o.premiumUsd!).length / settled.length) : null,
      totalPremiumUsd: round(totalPremiumUsd), totalPayoffUsd: round(totalPayoffUsd),
      payoffMultiple: totalPremiumUsd > 0 ? round(totalPayoffUsd / totalPremiumUsd) : null,
      bestMultiple: settled.length ? round(Math.max(...settled.map(o => o.payoffUsd! / o.premiumUsd!))) : null,
      month: owner ? budget.owner : budget.desk };
  };
  return { month: budget.month, enabled: budget.enabled, monthlyUsd: budget.monthlyUsd, owner: picker(true), desk: picker(false),
    method: "Ticket outcomes use intrinsic value at expiry; they are not account returns. Owner trades without a matching fill are excluded from graded returns. Monthly spend uses matched USD option fills where available, otherwise the logged premium reservation; payouts do not replenish the budget. Amendments do not spend twice." };
}
