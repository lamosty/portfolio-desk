#!/usr/bin/env bun
import { config } from "../src/config";
import { readGrokXRuns, type GrokRunRecord } from "../src/data/grok-x";
import { formatUsageMeasure, readGrokUsageHistory, type GrokUsageEntry } from "../src/data/grok-usage";

/** Read-only: what the grok-x runs between two dates took and found. Plain text out. */
const USAGE = "usage: bun scripts/grok-x-measure.ts --from YYYY-MM-DD --to YYYY-MM-DD";

/** Numeric usage fields, flattened one level ("usage.input_tokens"), so they can be summed across runs. */
export function usageNumbers(u: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(u)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (v && typeof v === "object" && !Array.isArray(v))
      for (const [k2, v2] of Object.entries(v)) if (typeof v2 === "number" && Number.isFinite(v2)) out[`${k}.${k2}`] = v2;
  }
  return out;
}

const round = (n: number) => Math.round(n * 10) / 10;
export function runLine(r: GrokRunRecord) {
  const usage = Object.entries(usageNumbers(r.usage)).map(([k, v]) => `${k} ${v}`).join(", ") || "no usage fields";
  const found = r.error ? `failed: ${r.error.slice(0, 120)}` : `${r.items.length} items${r.farside.length ? `, ${r.farside.length} Farside days` : ""}`;
  return `${r.startedAt}  ${r.seconds} s  ${found}  ${usage}`;
}

type Group = { runs: number; failures: number; skips: number; tokens: number; usd: number; searches: number; items: number; missed: number };
/** One run's share of a group: tokens from the CLI's usage total, price from its own cost field, searches summed over
 *  the batches (counted from the session log). A skip is a run stopped by a refused CLI version. */
function addRun(g: Group, r: GrokRunRecord) {
  const u = r.usage as { usage?: { total_tokens?: unknown }; total_cost_usd?: unknown };
  g.runs++;
  if (r.error) g.failures++;
  if (r.skipped) g.skips++;
  if (typeof u.usage?.total_tokens === "number") g.tokens += u.usage.total_tokens;
  if (typeof u.total_cost_usd === "number") g.usd += u.total_cost_usd;
  g.searches += (r.batches ?? []).reduce((s, b) => s + (b.xSearches ?? 0), 0);
  g.items += r.items.length;
  g.missed += r.missed?.length ?? 0;
}
export function groupTotals(runs: GrokRunRecord[], key: (r: GrokRunRecord) => string): string[] {
  const groups = new Map<string, Group>();
  for (const r of runs) {
    const k = key(r), g = groups.get(k) ?? { runs: 0, failures: 0, skips: 0, tokens: 0, usd: 0, searches: 0, items: 0, missed: 0 };
    addRun(g, r);
    groups.set(k, g);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([k, g]) =>
    `${k}: ${g.runs} runs, ${g.failures} failed, ${g.skips} skipped, ${g.tokens} tokens, $${g.usd.toFixed(2)}, ${g.searches} X searches, ${g.items} items, ${g.missed} accounts missed.`);
}

export function measure(runs: GrokRunRecord[], fromDay: string, toDay: string, usageHistory?: GrokUsageEntry[]): string {
  const ok = runs.filter(r => !r.error), out = [`Grok X runs ${fromDay} to ${toDay} (UTC days): ${runs.length} runs, ${runs.length - ok.length} failed.`];
  const usageLines = usageHistory ? formatUsageMeasure(usageHistory, fromDay, toDay) : [];
  if (!runs.length) return usageLines.length ? [...out, "", ...usageLines].join("\n") : out[0]!;
  out.push("", ...runs.map(runLine), "");
  // Runs from before run types existed count as on-demand.
  out.push("By type:", ...groupTotals(runs, r => r.type ?? "on-demand"), "", "By day (UTC):", ...groupTotals(runs, r => r.startedAt.slice(0, 10)), "");
  const seconds = runs.reduce((s, r) => s + r.seconds, 0), items = ok.reduce((s, r) => s + r.items.length, 0);
  out.push(`Totals: ${round(seconds)} s, ${items} items.`, `Averages per run: ${round(seconds / runs.length)} s${ok.length ? `, ${round(items / ok.length)} items per successful run` : ""}.`);
  const totals = new Map<string, { sum: number; n: number }>();
  for (const r of runs) for (const [k, v] of Object.entries(usageNumbers(r.usage))) { const t = totals.get(k) ?? { sum: 0, n: 0 }; t.sum += v; t.n++; totals.set(k, t); }
  for (const [k, t] of [...totals].sort(([a], [b]) => a.localeCompare(b)))
    out.push(`${k}: total ${round(t.sum)}, average ${round(t.sum / t.n)} over ${t.n} runs.`);
  if (usageLines.length) out.push("", ...usageLines);
  return out.join("\n");
}

export function main(args = process.argv.slice(2)): number {
  const at = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const fromDay = at("--from"), toDay = at("--to"), day = /^\d{4}-\d{2}-\d{2}$/;
  if (!fromDay || !toDay || !day.test(fromDay) || !day.test(toDay)) { console.error(USAGE); return 2; }
  const from = Date.parse(`${fromDay}T00:00:00Z`), to = Date.parse(`${toDay}T00:00:00Z`) + 864e5;
  const runs = readGrokXRuns(config().dataDir).filter(r => { const t = Date.parse(r.startedAt); return t >= from && t < to; });
  console.log(measure(runs, fromDay, toDay, readGrokUsageHistory()));
  return 0;
}

if (import.meta.main) process.exitCode = main();
