import { sessionClock, usRegularCloseMinute } from "./volume";

/** How old a returned price is, so no reader quotes a late price as live.
 * Only US regular hours mark a price late: outside them the tools keep their own
 * session labels (premarket, overnight, last close), and an hour-old close is expected. */
export type PriceFreshness = { asOf: string | null; ageMinutes: number | null; late: boolean; lateLine?: string };

export const LATE_AFTER_MINUTES = 5;

const nyTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const nyDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

export function usRegularSessionOpen(now: string) {
  const clock = sessionClock(now), close = usRegularCloseMinute(clock.date);
  return close !== undefined && clock.minute >= 570 && clock.minute < close;
}

export function priceFreshness(priceTime: string | null | undefined, now = new Date().toISOString()): PriceFreshness {
  const at = priceTime ? Date.parse(priceTime) : NaN;
  const asOf = Number.isFinite(at) ? new Date(at).toISOString() : null;
  // A time slightly ahead of this machine's clock is clock skew, not a late price.
  const ageMinutes = Number.isFinite(at) ? Math.max(0, Math.floor((Date.parse(now) - at) / 60_000)) : null;
  if (!usRegularSessionOpen(now)) return { asOf, ageMinutes, late: false };
  if (asOf === null) return { asOf, ageMinutes, late: true, lateLine: "late: time unknown" };
  // Strictly more than five minutes; whole minutes are shown, the boundary uses the exact age.
  if (Date.parse(now) - at <= LATE_AFTER_MINUTES * 60_000) return { asOf, ageMinutes, late: false };
  const sameDay = sessionClock(asOf).date === sessionClock(now).date;
  const when = `${sameDay ? "" : `${nyDay.format(at)} `}${nyTime.format(at)} New York`;
  return { asOf, ageMinutes, late: true, lateLine: `late: price from ${when}, ${ageMinutes} minute${ageMinutes === 1 ? "" : "s"} old` };
}

/** The fields a tool row carries: asOf always, late and its line only when late. */
export function freshnessFields(priceTime: string | null | undefined, now?: string) {
  const f = priceFreshness(priceTime, now);
  return { asOf: f.asOf, ...(f.late ? { late: true as const, lateLine: f.lateLine! } : {}) };
}
