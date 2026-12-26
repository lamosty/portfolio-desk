import { deskTimeZone } from "./config";
type OrderWindow = {
  origin?: string;
  createdAt: string;
  watchIdentity?: { anchorAt: string };
};

const calendarDay = (at: string, timeZone: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(at));

/** Owners can execute before telling the desk. Only their records admit earlier
 * fills on the creation day's local calendar; desk intents retain their anchor.
 * Callers still enforce their existing upper bound and all economic terms. */
export function orderFillMeetsLowerBound(idea: OrderWindow, fill: { at: string | null; date?: string }): boolean {
  const owner = idea.origin === "owner";
  const created = owner ? idea.createdAt : idea.watchIdentity?.anchorAt ?? idea.createdAt;
  if (fill.at) return owner
    ? calendarDay(fill.at, deskTimeZone()) >= calendarDay(created, deskTimeZone())
    : Date.parse(fill.at) >= Date.parse(created);
  if (!fill.date) return false;
  const date = fill.date.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  // Date-only statements cannot order desk fills within the intent's US session.
  return owner ? date >= calendarDay(created, deskTimeZone()) : date > calendarDay(created, "America/New_York");
}
