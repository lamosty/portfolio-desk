import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../src/config";
import { collectBtcFlows } from "../src/data/btc-flows";
import { BTC_FLOWS_BACKFILL_FROM } from "../src/data/btc-premium";
import { dayStart, isoDay } from "../src/data/btc-series";
import type { PolitePolicy } from "../src/data/polite-http";

// Plain data job, no model: refreshes the stored daily bitcoin flow series (Coinbase premium, perpetual
// funding and open interest, CME weekly open interest), plus quarterly SEC bitcoin fund filings.
// A daily run reads the last seven days (five weeks for CME); --backfill reads from 2026-01-01,
// or from --from <YYYY-MM-DD>. SEC filings always cover all quarters since each fund's launch.

export class BtcUsageError extends Error {}
export type BtcCollectionDeps = { dataDir?: string; now?: () => number; policy?: PolitePolicy; signal?: AbortSignal };

function parse(args: string[]) {
  let backfill = false, from: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--backfill") backfill = true;
    else if (args[i] === "--from" && args[i + 1] && !from) from = args[++i];
    else throw new BtcUsageError("Usage: collect-btc-flows.ts [--backfill [--from YYYY-MM-DD]]");
  }
  if (from && !backfill) throw new BtcUsageError("--from belongs to --backfill.");
  if (from && !(/^\d{4}-\d{2}-\d{2}$/.test(from) && Number.isFinite(dayStart(from)) && isoDay(dayStart(from)) === from)) throw new BtcUsageError("--from needs a date as YYYY-MM-DD.");
  return { mode: backfill ? "backfill" as const : "daily" as const, from: backfill ? from ?? BTC_FLOWS_BACKFILL_FROM : undefined };
}

export async function runBtcFlowCollection(args: string[], deps: BtcCollectionDeps = {}) {
  const options = parse(args), dataDir = deps.dataDir ?? config().dataDir, now = (deps.now ?? Date.now)();
  const result = await collectBtcFlows({ root: dataDir, now, ...(options.from ? { from: options.from } : {}), policy: deps.policy, signal: deps.signal });
  const lines: string[] = [], failed: string[] = [], skipped: string[] = [];
  let added = 0, changed = 0;
  for (const [name, r] of Object.entries(result)) {
    if ("error" in r) { failed.push(name); lines.push(`${name}: failed, ${r.error}`); continue; }
    if ("skipped" in r) { skipped.push(name); lines.push(r.skipped); continue; }
    added += r.added; changed += r.changed;
    const unit = name === "fundFilings" ? "quarterly records" : "days";
    const missing = "missing" in r && r.missing ? ` ${r.missing} quarterly records have missing figures.` : "";
    lines.push(`${name}: ${r.stored} ${unit} read, ${r.added} added, ${r.changed} changed, newest ${r.lastDate ?? "none"}.${missing}`);
  }
  const status = { ranAt: new Date(now).toISOString(), mode: options.mode, ...(options.from ? { from: options.from } : {}), series: result };
  const logs = join(dataDir, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const file = join(logs, "collect-btc-flows-status.json"), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  const count = Object.keys(result).length;
  const sentence = `Bitcoin flow series${options.mode === "backfill" ? ` backfill from ${options.from}` : ""}: ${count - failed.length - skipped.length} of ${count} sources read`
    + `${failed.length ? `, failed: ${failed.join(", ")}` : ""}${skipped.length ? `, skipped: ${skipped.join(", ")}` : ""}; ${added} records added, ${changed} changed.`;
  return { status, lines: [...lines, sentence], exitCode: failed.length ? 1 : 0 };
}

if (import.meta.main) {
  try {
    const result = await runBtcFlowCollection(process.argv.slice(2));
    for (const line of result.lines) console.log(line);
    process.exitCode = result.exitCode;
  } catch (error) {
    console.log(error instanceof BtcUsageError ? `Bitcoin flow series collection not run: ${error.message}` : "Bitcoin flow series collection stopped on an unexpected failure; nothing was printed from the request.");
    process.exitCode = 2;
  }
}
