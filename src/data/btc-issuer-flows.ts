import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOLIDAYS_THROUGH, isTradingDay, nextTradingDay } from "../calc/forced-flow";

/** Local inputs only. No issuer has cleared the automated-access review in docs/jobs.md. */
export const issuerFlowFile = (root: string) => join(root, "btc-issuer-observations.json");
export type IssuerObservation = {
  fund: string; date: string; sharesOutstanding: number | null; navUsd: number | null;
  sharesAsOf: string | null; navAsOf: string | null;
  /** Shares newly received for each old share on this session, 1 for no split; null means unknown. */
  splitNewPerOld: number | null;
  source: { name: string; url: string };
};
export type IssuerFlowInputs = { version: 1; funds: string[]; observations: IssuerObservation[] };
export type IssuerFlowDay = {
  date: string; source: "issuer-estimate"; funds: Record<string, number | null>;
  totalUsdM: number | null; reported: number; expected: number; cohort: string;
};

/** Strict, unquoted CSV for manually prepared observations; JSON supports names or URLs containing commas. */
export function parseIssuerCsv(text: string): IssuerFlowInputs {
  const lines = text.trim().split(/\r?\n/), header = "fund,date,sharesOutstanding,navUsd,sharesAsOf,navAsOf,splitNewPerOld,sourceName,sourceUrl";
  if (lines.shift() !== header) throw new Error("Issuer CSV header is invalid.");
  const observations = lines.map(line => {
    const cells = line.split(",");
    if (cells.length !== 9 || line.includes('"')) throw new Error("Issuer CSV requires nine unquoted fields; use JSON for commas or quotes.");
    const [fund, date, shares, nav, sharesDate, navDate, split, name, url] = cells as [string, string, string, string, string, string, string, string, string];
    const numeric = (v: string) => v === "" || v === "null" ? null : /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : NaN;
    return { fund, date, sharesOutstanding: numeric(shares), navUsd: numeric(nav), sharesAsOf: sharesDate || null,
      navAsOf: navDate || null, splitNewPerOld: numeric(split), source: { name, url } };
  });
  return parseIssuerInputs({ version: 1, funds: [...new Set(observations.map(r => r.fund))], observations });
}

export function fiveSessionTotal(days: IssuerFlowDay[], end: number): number | null {
  const recent = days.slice(Math.max(0, end - 4), end + 1), last = days[end];
  if (!last || recent.length !== 5 || recent.some((d, i) => d.totalUsdM === null || d.cohort !== last.cohort
    || d.date < "2026-01-01" || d.date > HOLIDAYS_THROUGH || i > 0 && nextTradingDay(recent[i - 1]!.date) !== d.date)) return null;
  return Math.round(recent.reduce((s, d) => s + d.totalUsdM!, 0) * 1e8) / 1e8;
}

export function issuerFlowsCsv(inputs: IssuerFlowInputs): string {
  inputs = parseIssuerInputs(inputs);
  const days = estimateIssuerDays(inputs), funds = [...inputs.funds].sort();
  const usd = (m: number | null | undefined) => m == null ? "" : String(Math.round(m * 1e8) / 100);
  return [`date,${funds.map(f => `${f}_usd`).join(",")},covered_funds,full_total_usd,five_session_total_usd`,
    ...days.map((d, i) => [d.date, ...funds.map(f => usd(d.funds[f])), d.reported, usd(d.totalUsdM), usd(fiveSessionTotal(days, i))].join(","))].join("\n") + "\n";
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const date = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const number = (v: unknown, positive = false): v is number | null => v === null || typeof v === "number" && Number.isFinite(v) && (positive ? v > 0 : v >= 0);
const fund = (v: unknown): v is string => typeof v === "string" && /^[A-Z][A-Z0-9.-]{0,19}$/.test(v);
const canonical = (s: string) => s === "ARKB" ? "TBIT" : s;

export function parseIssuerInputs(value: unknown): IssuerFlowInputs {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.funds) || !value.funds.length
    || !value.funds.every(fund) || new Set(value.funds.map(canonical)).size !== value.funds.length || !Array.isArray(value.observations))
    throw new Error("Invalid issuer input header: version 1, distinct funds and observations are required.");
  const funds = value.funds.map(canonical).sort(), seen = new Set<string>();
  const observations: IssuerObservation[] = value.observations.map((v: unknown) => {
    if (!object(v) || !fund(v.fund) || !funds.includes(canonical(v.fund)) || !date(v.date) || !isTradingDay(v.date)
      || !number(v.sharesOutstanding) || !number(v.navUsd, true) || !number(v.splitNewPerOld, true)
      || !(v.sharesAsOf === null || date(v.sharesAsOf)) || !(v.navAsOf === null || date(v.navAsOf))
      || !object(v.source) || typeof v.source.name !== "string" || !v.source.name.trim()
      || typeof v.source.url !== "string" || !/^https?:\/\/[^\s]+$/.test(v.source.url))
      throw new Error("Invalid issuer observation: explicit dates, nullable inputs and a source are required.");
    const row = { ...v, fund: canonical(v.fund) } as IssuerObservation, key = `${row.fund}:${row.date}`;
    if (seen.has(key)) throw new Error("Duplicate fund/session in issuer input.");
    seen.add(key);
    return row;
  });
  return { version: 1, funds, observations: observations.sort((a, b) => a.date.localeCompare(b.date) || a.fund.localeCompare(b.fund)) };
}

export function readIssuerInputs(root: string): IssuerFlowInputs | undefined {
  const path = issuerFlowFile(root);
  return existsSync(path) ? parseIssuerInputs(JSON.parse(readFileSync(path, "utf8"))) : undefined;
}

/** Merge only supplied fund/sessions. Explicit null replaces an old value; omission leaves it intact.
 * Derive on read so a late/corrected count also repairs the following session and rolling totals. */
export function importIssuerInputs(root: string, value: unknown) {
  const incoming = parseIssuerInputs(value), old = readIssuerInputs(root);
  const rows = new Map((old?.observations ?? []).map(r => [`${r.fund}:${r.date}`, r]));
  let added = 0, changed = 0;
  for (const row of incoming.observations) {
    const key = `${row.fund}:${row.date}`, before = rows.get(key);
    if (!before) added++;
    else if (JSON.stringify(before) !== JSON.stringify(row)) changed++;
    rows.set(key, row);
  }
  // Keep the union: a small correction file cannot silently shrink the coverage denominator.
  const merged = parseIssuerInputs({ version: 1, funds: [...new Set([...(old?.funds ?? []), ...incoming.funds])], observations: [...rows.values()] });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = issuerFlowFile(root), temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(temp, 0o600); renameSync(temp, file);
  return { added, changed, stored: merged.observations.length, lastDate: merged.observations.at(-1)?.date };
}

/** Assets are not flows. Adjust yesterday's shares to today's units, then value only the delta at today's NAV.
 * Never bridge a missing exchange session or an unknown calendar year. */
export function estimateIssuerDays(inputs: IssuerFlowInputs): IssuerFlowDay[] {
  inputs = parseIssuerInputs(inputs);
  const index = new Map(inputs.observations.map(r => [`${r.fund}:${r.date}`, r]));
  const prior = new Map<string, IssuerObservation>();
  const dates = [...new Set(inputs.observations.map(r => r.date))].sort();
  return dates.map(date => {
    const funds: Record<string, number | null> = {};
    for (const fund of inputs.funds) {
      const current = index.get(`${fund}:${date}`);
      const previous = prior.get(fund);
      let flow: number | null = null;
      if (current && previous && date >= "2026-01-01" && date <= HOLIDAYS_THROUGH && nextTradingDay(previous.date) === date
        && previous.sharesAsOf === previous.date && current.sharesAsOf === date && current.navAsOf === date
        && previous.sharesOutstanding !== null && current.sharesOutstanding !== null && current.navUsd !== null && current.splitNewPerOld !== null) {
        const adjustedPrevious = previous.sharesOutstanding * current.splitNewPerOld;
        const delta = current.sharesOutstanding - adjustedPrevious;
        // Decimal split ratios can differ by one floating-point unit after multiplication.
        // Suppress only that representation error, so a neutral split is exactly zero.
        const neutral = Number.isFinite(delta) && Math.abs(delta) <= Number.EPSILON * Math.max(current.sharesOutstanding, adjustedPrevious) * 2;
        flow = neutral ? 0 : delta * current.navUsd / 1e6;
        if (!Number.isFinite(flow)) throw new Error("Issuer flow estimate overflowed.");
        if (Object.is(flow, -0)) flow = 0;
      }
      funds[fund] = flow;
      if (current) prior.set(fund, current);
    }
    const values = Object.values(funds), reported = values.filter(v => v !== null).length;
    return { date, source: "issuer-estimate", funds, totalUsdM: reported === inputs.funds.length ? Math.round(values.reduce<number>((s, v) => s + (v ?? 0), 0) * 1e8) / 1e8 : null,
      reported, expected: inputs.funds.length, cohort: inputs.funds.join(",") };
  });
}
