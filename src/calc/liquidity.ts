// US net liquidity and the dated liquidity line: pure arithmetic shared by the macro tool, the
// macro watch (scripts/macro-watch.ts through src/morning-warning.ts) and the liquidity study
// (scripts/liquidity-study.ts). No reads here; callers pass FRED observations.

export type LiqObs = { date: string; value: number };

/** The last observation on or before a date (observations sorted by date). */
export function obsAt(obs: readonly LiqObs[], date: string): LiqObs | undefined {
  let lo = 0, hi = obs.length - 1, hit: LiqObs | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (obs[mid]!.date <= date) { hit = obs[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return hit;
}

const minusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 864e5).toISOString().slice(0, 10);
const round0 = (x: number) => Math.round(x);

export type NetLiquidityInputs = { balanceSheet: readonly LiqObs[]; treasuryAccount: readonly LiqObs[]; reverseRepo: readonly LiqObs[] };
export const NET_LIQUIDITY_DEFINITION = "Fed balance sheet (WALCL) minus Treasury General Account (WTREGEN) minus overnight reverse repo (RRPONTSYD)";

/** Net liquidity in billions of dollars on a date: WALCL and WTREGEN are in millions, reverse repo in billions.
 *  Each part is its last reading on or before the date; undefined when any part has none or is zero. */
export function netLiquidityAt(x: NetLiquidityInputs, date: string): number | undefined {
  const [a, b, c] = [obsAt(x.balanceSheet, date), obsAt(x.treasuryAccount, date), obsAt(x.reverseRepo, date)];
  return a && b && c ? (a.value - b.value - c.value * 1000) / 1000 : undefined;
}

/** The date where all three parts have reported, so a lagging Treasury account isn't mixed with a newer balance sheet. */
export function netLiquidityDate(x: NetLiquidityInputs): string {
  return [x.balanceSheet.at(-1)?.date ?? "", x.treasuryAccount.at(-1)?.date ?? "", x.reverseRepo.at(-1)?.date ?? ""].sort()[0]!;
}

/** Change in billions over `days` calendar days ending on `date`, rounded to whole billions. */
export function netLiquidityChange(x: NetLiquidityInputs, date: string, days: number): number | undefined {
  const now = netLiquidityAt(x, date), then = netLiquidityAt(x, minusDays(date, days));
  return now !== undefined && then !== undefined ? round0(now - then) : undefined;
}

/** The Treasury cash account's share of the change over `days` ending on `date`, in whole billions, signed as its
 *  effect on net liquidity: the account falling (the Treasury spending its cash) raises net liquidity. */
export function treasuryCashEffect(x: NetLiquidityInputs, date: string, days: number): number | undefined {
  const now = obsAt(x.treasuryAccount, date), then = obsAt(x.treasuryAccount, minusDays(date, days));
  return now && then ? round0((then.value - now.value) / 1000) : undefined;
}

export type NetLiquidityView = { date: string; billionsUsd?: number; chg1w?: number; chg4w?: number; chg13w?: number };
/** The latest net liquidity with its 1-, 4- and 13-week changes; the shape of `macro.netLiquidity` without its definition. */
export function netLiquidityView(x: NetLiquidityInputs): NetLiquidityView {
  const date = netLiquidityDate(x);
  if (!date) return { date };
  const now = netLiquidityAt(x, date);
  return { date, billionsUsd: now !== undefined ? round0(now) : undefined,
    chg1w: netLiquidityChange(x, date, 7), chg4w: netLiquidityChange(x, date, 28), chg13w: netLiquidityChange(x, date, 91) };
}

/** SOFR minus IORB in basis points on each SOFR day that has a reserve-rate reading for the same day. */
export function repoReserveGaps(sofr: readonly LiqObs[], iorb: readonly LiqObs[]): { date: string; bp: number }[] {
  const reserveRate = new Map(iorb.map(o => [o.date, o.value]));
  return sofr.flatMap(o => reserveRate.has(o.date) && Number.isFinite(o.value) ? [{ date: o.date, bp: Math.round((o.value - reserveRate.get(o.date)!) * 100) }] : []);
}

// ---- The liquidity line (macro.liquidityLine) ----

export const LIQUIDITY_STUDY_FILE = "liquidity-study.json";
export const UNTESTED_LABEL = "Untested: no study yet.";

/** The label sentence from the study's result file, or the untested label when it is missing or malformed. */
export function liquidityStudyLabel(file: unknown): string {
  const f = file as { version?: unknown; label?: unknown } | undefined;
  return f && f.version === 1 && typeof f.label === "string" && f.label.trim() && f.label.length <= 600 ? f.label.trim() : UNTESTED_LABEL;
}

export type LiquidityLineInputs = NetLiquidityInputs & { reserves: readonly LiqObs[]; sofr: readonly LiqObs[]; iorb: readonly LiqObs[]; swapLines: readonly LiqObs[] };
/** Calendar days after which each part no longer counts as current; from the FRED series list's lags. */
export type LiquidityLineLags = { netLiquidity: number; reserves: number; repoGap: number; swapLines: number };
type Missing = { unavailable: string; latestDate?: string };
export type LiquidityLine = {
  asOf: string;
  /** treasuryCashChg1w/4w: the Treasury cash account's part of each change, signed as its effect on net liquidity. */
  netLiquidity: { date: string; billionsUsd: number; chg1w?: number; chg4w?: number; treasuryCashChg1w?: number; treasuryCashChg4w?: number } | Missing;
  reserves: { date: string; trillionsUsd: number } | Missing;
  repoGap: { date: string; basisPoints: number; sofrPct: number; iorbPct: number } | Missing;
  swapLines: { date: string; billionsUsd: number } | Missing;
  label: string;
  text: string;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Dec 10", with the year only when it differs from the as-of year. */
export function shortDate(date: string, asOf: string): string {
  const text = `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
  return date.slice(0, 4) === asOf.slice(0, 4) ? text : `${text}, ${date.slice(0, 4)}`;
}
const age = (date: string, asOf: string) => (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 864e5;
const money = (x: number, digits = 0) => x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const missing = (latest: string | undefined, asOf: string, maxDays: number): Missing | undefined =>
  !latest ? { unavailable: "no data" } : age(latest, asOf) > maxDays ? { unavailable: "no current data", latestDate: latest } : undefined;
const missingText = (name: string, m: Missing, asOf: string) => `${name}: ${m.unavailable}${m.latestDate ? ` (latest reading ${shortDate(m.latestDate, asOf)})` : ""}`;

/** The Treasury cash clause for one change: "of it" when the account explains part of a move in the same direction,
 *  otherwise what it added or took. Spending down the cash reverses when tax receipts refill the account, said once. */
function treasuryWords(chg: number | undefined, cash: number | undefined, state: { reversalSaid: boolean }): string {
  if (cash === undefined || cash === 0) return "";
  const amount = `$${money(Math.abs(cash))} billion`, spend = cash > 0;
  const part = chg !== undefined && chg !== 0 && Math.sign(chg) === Math.sign(cash) && Math.abs(cash) <= Math.abs(chg);
  const text = part ? `, ${amount} of it the Treasury ${spend ? "spending down" : "building up"} its cash`
    : `, with the Treasury ${spend ? "spending down its cash adding" : "building up its cash taking"} ${amount}`;
  if (!spend || state.reversalSaid) return text;
  state.reversalSaid = true;
  return `${text}, which reverses when tax receipts refill it`;
}

function moveWords(chg1w: number | undefined, chg4w: number | undefined, cash1w?: number, cash4w?: number): string {
  const word = (x: number) => x > 0 ? "up" : "down", state = { reversalSaid: false };
  const one = (chg1w === undefined ? "no one-week change" : chg1w === 0 ? "unchanged in a week" : `${word(chg1w)} $${money(Math.abs(chg1w))} billion in a week`)
    + treasuryWords(chg1w, cash1w, state);
  const four = treasuryWords(chg4w, cash4w, state);
  if (chg4w === undefined) return `${one}, no four-week change`;
  if (chg4w === 0) return `${one} and unchanged in four weeks${four}`;
  // With a Treasury clause in between, the four-week direction is said again so the sentence stays clear.
  const clause1w = !!(cash1w ?? 0), same = chg1w !== undefined && chg1w !== 0 && Math.sign(chg1w) === Math.sign(chg4w) && !clause1w;
  return `${one}${clause1w ? "," : ""} and ${same ? "" : `${word(chg4w)} `}$${money(Math.abs(chg4w))} billion in four weeks${four}`;
}

/** Pure: the one dated liquidity line. Every part carries its own date; a part without current data says so in place. */
export function liquidityLine(x: LiquidityLineInputs, asOf: string, lags: LiquidityLineLags, label: string): LiquidityLine {
  const net = netLiquidityView(x);
  const netMissing = net.billionsUsd === undefined ? { unavailable: "no data", ...(net.date ? { latestDate: net.date } : {}) } : missing(net.date, asOf, lags.netLiquidity);
  const cash1w = net.date ? treasuryCashEffect(x, net.date, 7) : undefined, cash4w = net.date ? treasuryCashEffect(x, net.date, 28) : undefined;
  const netLiquidity = netMissing ?? { date: net.date, billionsUsd: net.billionsUsd!, ...(net.chg1w !== undefined ? { chg1w: net.chg1w } : {}), ...(net.chg4w !== undefined ? { chg4w: net.chg4w } : {}),
    ...(cash1w !== undefined ? { treasuryCashChg1w: cash1w } : {}), ...(cash4w !== undefined ? { treasuryCashChg4w: cash4w } : {}) };
  const r = x.reserves.at(-1), rMissing = missing(r?.date, asOf, lags.reserves);
  const reserves = rMissing ?? { date: r!.date, trillionsUsd: Math.round(r!.value / 1e4) / 100 };
  const gaps = repoReserveGaps(x.sofr, x.iorb), g = gaps.at(-1), gMissing = missing(g?.date, asOf, lags.repoGap);
  const repoGap = gMissing ?? { date: g!.date, basisPoints: g!.bp, sofrPct: x.sofr.find(o => o.date === g!.date)!.value, iorbPct: x.iorb.find(o => o.date === g!.date)!.value };
  const s = x.swapLines.at(-1), sMissing = missing(s?.date, asOf, lags.swapLines);
  const swapLines = sMissing ?? { date: s!.date, billionsUsd: Math.round(s!.value / 100) / 10 };

  const parts = [
    "unavailable" in netLiquidity ? missingText("net liquidity", netLiquidity, asOf)
      : `net liquidity $${money(netLiquidity.billionsUsd)} billion on ${shortDate(netLiquidity.date, asOf)}, ${moveWords(netLiquidity.chg1w, netLiquidity.chg4w, netLiquidity.treasuryCashChg1w, netLiquidity.treasuryCashChg4w)}`,
    "unavailable" in reserves ? missingText("bank reserves", reserves, asOf) : `bank reserves $${money(reserves.trillionsUsd, 2)} trillion (${shortDate(reserves.date, asOf)})`,
    "unavailable" in repoGap ? missingText("repo rate against the reserve rate", repoGap, asOf)
      : `repo rate ${repoGap.basisPoints === 0 ? "level with" : `${Math.abs(repoGap.basisPoints)} basis ${Math.abs(repoGap.basisPoints) === 1 ? "point" : "points"} ${repoGap.basisPoints > 0 ? "above" : "below"}`} the reserve rate (${shortDate(repoGap.date, asOf)})`,
    "unavailable" in swapLines ? missingText("swap lines", swapLines, asOf) : `swap lines $${money(swapLines.billionsUsd, 1)} billion (${shortDate(swapLines.date, asOf)})`,
  ];
  return { asOf, netLiquidity, reserves, repoGap, swapLines, label, text: `Liquidity: ${parts.join("; ")}. ${label}` };
}
