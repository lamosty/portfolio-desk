import type { FlowFlag, FlowSweep } from "../calc/flow";
import { flowSweeps, latestFlowDate } from "./flow";
import { optionPositioning } from "./positioning";
import { savedHoldingSymbols } from "./report-dates";
import { sessionClock } from "./volume";

/** One dated line for a held name from the stored positioning chain and the flow collector's
 * newest file. Context only: unusual flow has no established predictive edge here, and the
 * walls and gamma sign rest on the published convention, not observed dealer holdings. */
export const POSITIONING_LABEL = "Assumed positioning, no tested edge.";
const LIMIT = 300;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (at: string) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(at) ? at : sessionClock(at).date;
  return `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
};
const num = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const usd = (n: number) => n >= 1e6 ? `$${(n / 1e6).toFixed(1)}m` : `$${Math.max(1, Math.round(n / 1e3))}k`;
const premium = (f: FlowFlag) => f.volume * f.mid * 100;

type Wall = { strikes: number[] } | null | undefined;
export type PositioningSummary = { asOf?: string | null; snapshotAsOf?: string; netDealerGammaPer1Pct?: number | null; callWall?: Wall; putWall?: Wall; refreshUnavailable?: string };
export type FlowState = { date?: string; sweep?: FlowSweep; unreadable?: boolean };

function optionsPart(v: PositioningSummary | undefined, refreshed: boolean) {
  if (!v) return "Options chain unreadable.";
  if (!v.snapshotAsOf) return refreshed ? "No stored options chain; refresh failed." : "No stored options chain; withOptions=true fetches one for 1 credit.";
  if (!v.asOf) return `Options chain from ${day(v.snapshotAsOf)} has no unexpired contracts.`;
  const wall = (w: Wall) => w?.strikes.length ? w.strikes.slice(0, 2).map(num).join("/") : "unknown";
  const n = v.netDealerGammaPer1Pct;
  const gamma = typeof n !== "number" ? "net dealer gamma unknown"
    : n < 0 ? "dealers assumed short gamma, so hedging adds to moves"
    : n > 0 ? "dealers assumed long gamma, so hedging damps moves" : "dealers assumed flat gamma";
  return `Options ${day(v.asOf)}${v.refreshUnavailable ? " (refresh failed, stored)" : ""}: call wall ${wall(v.callWall)}, put wall ${wall(v.putWall)}; ${gamma}.`;
}

/** The flow file records contract volume, never buyer or seller, so a writer cannot be shown.
 * Two same-side flagged prints within 2% of each other in size (250+ contracts) look like a roll. */
function rollPair(flags: FlowFlag[]) {
  for (let i = 0; i < flags.length; i++) for (let j = i + 1; j < flags.length; j++) {
    const a = flags[i]!, b = flags[j]!, lo = Math.min(a.volume, b.volume), hi = Math.max(a.volume, b.volume);
    if (a.side === b.side && a.optionSymbol !== b.optionSymbol && lo >= 250 && lo / hi >= .98) return [a, b] as const;
  }
}

function flowPart(f: FlowState, withPremium: boolean, withRoll: boolean) {
  if (!f.date) return "No flow file yet.";
  if (f.unreadable) return `Flow ${day(f.date)}: file unreadable.`;
  if (!f.sweep) return `Flow ${day(f.date)}: not swept.`;
  const flags = f.sweep.flags;
  if (!flags.length) return `Flow ${day(f.date)}: no flagged prints.`;
  const top = [...flags].sort((a, b) => premium(b) - premium(a) || b.volume - a.volume)[0]!;
  const roll = withRoll ? rollPair(flags) : undefined;
  return `Flow ${day(f.date)}: ${flags.length === 1 ? "1 flagged print:" : `${flags.length} flagged prints, largest`} ${top.side} ${num(top.strike)} expiring ${day(top.expiry)}, volume ${num(top.volume)} vs open interest ${num(top.openInterest)}${withPremium ? ` (${usd(premium(top))})` : ""}${roll ? `; matching ${roll[0].side} sizes ${num(roll[0].volume)} and ${num(roll[1].volume)} look like a roll` : ""}.`;
}

/** Drops the roll clause, then the premium, before any hard cut, so the line stays under 300 characters. */
export function formatPositioningLine(view: PositioningSummary | undefined, flow: FlowState, refreshed = false) {
  const options = optionsPart(view, refreshed);
  for (const [withPremium, withRoll] of [[true, true], [true, false], [false, false]] as const) {
    const line = `${POSITIONING_LABEL} ${options} ${flowPart(flow, withPremium, withRoll)}`;
    if (line.length <= LIMIT) return line;
  }
  return `${POSITIONING_LABEL} ${options} ${flowPart(flow, false, false)}`.slice(0, LIMIT - 1) + "…";
}

function flowState(sym: string): FlowState {
  let date: string | undefined;
  try {
    date = latestFlowDate();
    return date ? { date, sweep: flowSweeps(date).filter((s) => s.symbol === sym).at(-1) } : {};
  } catch { return { date, unreadable: true }; }
}

/** Undefined unless the newest saved account reading (or a newer Flex statement) holds the
 * name as stock or as an option's underlying. refresh=true spends optionPositioning's one credit,
 * only when the stored chain predates today's New York date. */
export async function heldPositioning(symbol: string, refresh = false, holdings: () => string[] = savedHoldingSymbols): Promise<string | undefined> {
  const sym = symbol.toUpperCase();
  try { if (!holdings().some((s) => s.toUpperCase() === sym)) return undefined; }
  catch { return undefined; }
  let view: PositioningSummary | undefined, refreshed = false;
  try {
    view = await optionPositioning(sym) as PositioningSummary;
    // A chain stored on today's New York date needs no paid refresh; an older or missing one does.
    if (refresh && (!view.snapshotAsOf || sessionClock(view.snapshotAsOf).date < sessionClock(new Date().toISOString()).date)) {
      view = await optionPositioning(sym, true) as PositioningSummary; refreshed = true;
    }
  } catch { view = undefined; }
  return formatPositioningLine(view, flowState(sym), refreshed);
}
