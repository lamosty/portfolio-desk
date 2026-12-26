import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config, ownTerms } from "../src/config";
import { FredError } from "../src/data/fred";
import { MACRO_SERIES, MacroStoreError, macroStatusFile, mergeMacroSeries, readMacroSeries, readMacroStatus, type MacroSeriesSpec, type MacroSeriesState, type MacroStatus } from "../src/data/macro-series";
import { MACRO_READERS, MacroSourceError, type MacroSourceReader } from "../src/data/macro-sources";
import type { PolitePolicy } from "../src/data/polite-http";

// Plain data job, no model: refreshes the saved public macro series. The daily run asks each
// series for its look-back window; --backfill asks for each source's whole history.

export type MacroCollectionDeps = {
  dataDir?: string; now?: () => number; series?: readonly MacroSeriesSpec[];
  readers?: Partial<Record<MacroSeriesSpec["source"], MacroSourceReader>>; policy?: PolitePolicy; signal?: AbortSignal;
};
export class MacroUsageError extends Error {}

function parse(args: string[], series: readonly MacroSeriesSpec[]) {
  let backfill = false, only: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--backfill") backfill = true;
    else if (args[i] === "--only" && args[i + 1] && !only) only = args[++i];
    else throw new MacroUsageError("Usage: collect-macro-series.ts [--backfill] [--only <key>]");
  }
  if (only && !series.some(s => s.key === only)) throw new MacroUsageError(`Unknown macro series key; known keys: ${series.map(s => s.key).join(", ")}.`);
  return { mode: backfill ? "backfill" as const : "daily" as const, only };
}

// Only the desk's own error texts are kept: a transport or runtime message may carry an address.
const reason = (error: unknown) => error instanceof MacroSourceError || error instanceof MacroStoreError || error instanceof FredError ? error.message : "Unexpected failure.";
const ago = (now: number, days: number) => new Date(now - days * 864e5).toISOString().slice(0, 10);

export async function runMacroCollection(args: string[], deps: MacroCollectionDeps = {}) {
  const series = deps.series ?? MACRO_SERIES, options = parse(args, series);
  const dataDir = deps.dataDir ?? config().dataDir, now = deps.now ?? Date.now, readers = { ...MACRO_READERS, ...deps.readers };
  const signal = deps.signal ?? new AbortController().signal;
  const ranAt = new Date(now()).toISOString(), results: Record<string, MacroSeriesState> = {}, lines: string[] = [];
  const excluded = ownTerms("yahoo") ? [] : series.filter(s => s.source === "yahoo").map(s => s.key);
  // Absent means unattempted. Null means no usable rows this pass.
  // lastDate continues to describe the saved store for old consumers.
  const attempted: Record<string, string | null> = {};
  let skipped = 0;
  for (const spec of series.filter(s => !options.only || s.key === options.only)) {
    if (excluded.includes(spec.key)) {
      skipped++;
      lines.push(spec.key + " skipped because Yahoo is off.");
      continue;
    }
    if (spec.source === "fred") {
      results[spec.key] = { state: "live-only", added: 0, changed: 0 };
      lines.push(`${spec.key}: unavailable in the stored series. FRED is live only.`);
      continue;
    }
    attempted[spec.key] = null;
    // Sources are asked one after another; each source host keeps its own polite pacing.
    const start = options.mode === "backfill" || spec.lookBackDays === "all" ? undefined : ago(now(), spec.lookBackDays);
    try {
      const rows = await readers[spec.source](spec, start, signal, { policy: deps.policy, now: now() });
      if (rows.length === 0) {
        const lastDate = readMacroSeries(dataDir, spec.key)?.rows.at(-1)?.date;
        results[spec.key] = { state: "ok", added: 0, changed: 0, ...(lastDate ? { lastDate } : {}) };
        lines.push(`${spec.key}: no rows returned. Newest saved date ${lastDate ?? "none"}.`);
        continue;
      }
      const merged = mergeMacroSeries(dataDir, spec, rows, new Date(now()).toISOString());
      const received = rows.map(r => r.date).sort().at(-1)!;
      attempted[spec.key] = received;
      results[spec.key] = { state: "ok", added: merged.added, changed: merged.changed, ...(merged.lastDate ? { lastDate: merged.lastDate } : {}) };
      lines.push(`${spec.key}: ${merged.added} added, ${merged.changed} changed, newest ${received}${received !== merged.lastDate ? ` returned, newest saved ${merged.lastDate}` : ""}.`);
    } catch (error) {
      results[spec.key] = { state: "failed", added: 0, changed: 0, error: reason(error) };
      lines.push(`${spec.key}: failed, ${reason(error)}`);
    }
  }
  const prior = Object.entries(readMacroStatus(dataDir)?.series ?? {}).filter(([key]) => !excluded.includes(key));
  const status: MacroStatus & { excluded?: string[] } = {
    ranAt, mode: options.mode, attempted, series: { ...Object.fromEntries(prior), ...results },
    ...(excluded.length ? { excluded } : {}),
  };
  // A partial run must not carry forward a previous "ok" for a retired series.
  for (const spec of MACRO_SERIES) if (spec.source === "fred") status.series[spec.key] = { state: "live-only", added: 0, changed: 0 };
  const logs = join(dataDir, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const file = macroStatusFile(dataDir), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  const states = Object.values(results), count = (state: MacroSeriesState["state"]) => states.filter(s => s.state === state).length;
  const sum = (field: "added" | "changed") => states.reduce((n, s) => n + s[field], 0);
  const newest = Object.values(attempted).filter((d): d is string => !!d).sort().at(-1);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const sentence = `Macro series${options.mode === "backfill" ? " backfill" : ""}: ${count("ok")} read, ${count("live-only")} live only, ${count("failed")} failed; ${plural(sum("added"), "value", "values")} added, ${sum("changed")} changed; ${newest ? `newest ${newest}` : "no values saved"}.`;
  const empty = Object.keys(attempted).filter(k => attempted[k] === null && results[k]?.state === "ok");
  const summary = sentence + (empty.length ? " No rows returned for " + empty.join(", ") + "." : "")
    + (skipped ? " Yahoo disabled for " + skipped + "." : "");
  return { status, lines: [...lines, summary], exitCode: count("failed") ? 1 : 0 };
}

if (import.meta.main) {
  try {
    const result = await runMacroCollection(process.argv.slice(2));
    for (const line of result.lines) console.log(line);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.log(error instanceof MacroUsageError ? `Macro series collection not run: ${error.message}` : "Macro series collection stopped on an unexpected failure; nothing was printed from the request.");
    process.exitCode = 2;
  }
}
