// Hourly plain watcher for holdings' official news (SEC filing lists and reviewed resultsIr feeds).
// No model call, no phone or Telegram notification. Sends new items as one message to the triage
// conversation (falling back to the lead when watchTriage is unset).
//   bun scripts/official-news-watch.ts [--dry-run] [--as-of <ISO instant>]
import { config } from "../src/config";
import { politeExitCode } from "../src/data/polite-http";
import { notifyLead, watchTriageLink } from "../src/level-notify";
import {
  liveOfficialNewsReader,
  OFFICIAL_NEWS_HEADER,
  runOfficialNewsWatch,
  type Delivery,
  type OfficialNewsReader,
  type OfficialNewsRunResult,
} from "../src/official-news-watch";

export type ParsedArgs = { dryRun: boolean; asOf?: string };

export function parseOfficialNewsArgs(argv: string[]): ParsedArgs {
  let dryRun = false;
  let asOf: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--as-of") {
      const value = argv[++i];
      if (!value || !/(?:Z|[+-]\d{2}:?\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
        throw new Error("Usage: --as-of requires an ISO timestamp with a time zone (for example 2026-12-15T22:00:00Z).");
      }
      asOf = new Date(Date.parse(value)).toISOString();
    } else {
      throw new Error(`Usage: bun scripts/official-news-watch.ts [--dry-run] [--as-of <ISO instant>] (unknown flag: ${arg})`);
    }
  }
  return { dryRun, asOf };
}

export type OfficialNewsMainDeps = {
  root?: string;
  timeZone?: string;
  now?: () => string;
  holdings?: string[];
  isSkipped?: (symbol: string) => boolean;
  reader?: OfficialNewsReader;
  send?: (text: string, signal: AbortSignal) => Promise<Delivery>;
  print?: (line: string) => void;
  printError?: (line: string) => void;
  timeoutMs?: number;
};

export async function officialNewsWatchMain(argv: string[], deps: OfficialNewsMainDeps = {}): Promise<{ code: number; result?: OfficialNewsRunResult }> {
  const print = deps.print ?? (line => console.log(line));
  const printError = deps.printError ?? (line => console.error(line));
  let parsed: ParsedArgs;
  try {
    parsed = parseOfficialNewsArgs(argv);
  } catch (e) {
    printError(e instanceof Error ? e.message : "Invalid arguments.");
    return { code: 2 };
  }

  const cfg = deps.root && deps.reader && deps.send ? undefined : config();
  const root = deps.root ?? cfg!.dataDir;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? 5 * 60_000);
  const reader = deps.reader ?? liveOfficialNewsReader(signal);
  // Batched report: the promise is "within the hour", and Coplora holds a report at most 30 minutes.
  const send = deps.send ?? ((text: string, s: AbortSignal) => notifyLead(watchTriageLink(cfg!), text, OFFICIAL_NEWS_HEADER, s, undefined, undefined, true));

  const result = await runOfficialNewsWatch({
    root,
    asOf: parsed.asOf ?? (deps.now ? deps.now() : new Date().toISOString()),
    signal,
    dryRun: parsed.dryRun,
    timeZone: deps.timeZone,
    holdings: deps.holdings,
    isSkipped: deps.isSkipped,
    reader,
    send,
  });

  print(JSON.stringify(result, null, 2));
  // A triage message that didn't go out is a failed run even when an SEC refusal pause (exit 0) was also seen.
  const sendFailed = result.delivery === "failed" || result.delivery === "uncertain";
  return { code: sendFailed ? 1 : result.errors.length ? politeExitCode() : 0, result };
}

if (import.meta.main) {
  const { code } = await officialNewsWatchMain(process.argv.slice(2));
  process.exitCode = code;
}
