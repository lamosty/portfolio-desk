import { PUBLISHED_CALENDAR, settledUSSessionDate, usRegularCloseMinute } from "./data/volume";
import { plusDays, sessionInstant } from "./price-watch-model";

/** The demo always shows one evening: 17:30 in New York on the last finished full US trading day
 * from Monday to Thursday.
 * A visitor may start it on a holiday, a weekend, a Monday morning or a year from now. Made-up prices
 * that end on one day and a clock that runs on another would then blank the day's figures or compare
 * two different days, so the demo's data and its clock share this moment.
 * Early closes are skipped because their after-hours session has already ended at 17:30, Fridays
 * because the pages call that evening the weekend and leave the day's market moves out, and dates
 * after the published trading calendar keep showing its last December. */
export function demoMoment(now = new Date()): Date {
  const first = sessionInstant(plusDays(PUBLISHED_CALENDAR.first, 14), 1050), last = sessionInstant(plusDays(PUBLISHED_CALENDAR.last, -21), 1050);
  let day = settledUSSessionDate(new Date(Math.min(Math.max(now.getTime(), first), last)).toISOString());
  while (usRegularCloseMinute(day) !== 960 || new Date(`${day}T12:00:00Z`).getUTCDay() === 5) day = plusDays(day, -1);
  return new Date(sessionInstant(day, 1050));
}

/** Makes every `new Date()` and `Date.now()` answer `at`. Dates built from a value work as before and
 * timers keep running. The server puts this function's own source into each demo page as well, so
 * it may use nothing from outside its body. */
export function stopClock(at: number) {
  const Real = globalThis.Date;
  globalThis.Date = new Proxy(Real, {
    construct: (target, args) => args.length ? Reflect.construct(target, args) : new Real(at),
    apply: () => new Real(at).toString(),
    get: (target, key) => key === "now" ? () => at : Reflect.get(target, key),
  });
}
export const stopClockScript = (at: number) => `<script>(${stopClock.toString()})(${at})</script>`;
