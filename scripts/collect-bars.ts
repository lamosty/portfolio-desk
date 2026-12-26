import { deskTimeZone } from "../src/config";
import { politeExitCode } from "../src/data/polite-http";
import { collectBars } from "../src/data/collect-bars";
const args = process.argv.slice(2);
const value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
if (args.includes("--help")) {
  console.log(`collect-bars.sh [--dry-run] [--watchlist] [--limit N] [--symbols AAA,BBB] [--from YYYY-MM-DD] [--through YYYY-MM-DD]\nDaily schedule: weekdays 23:52 ${deskTimeZone()}. Default manual runs wait until after 17:00 America/New_York; explicit --through may backfill settled prior sessions. All pending symbols are selected by default; --limit explicitly bounds a batch. New histories start with one year; imported histories retain their original range. Rerun to repair remaining gaps. Explicit --from starts a bounded three-year window; repeat to advance to --through. Use a fresh store to extend history backwards. Incremental updates: missing sessions plus one overlap to detect price-basis changes. Keeps history, raw responses and dated coverage under DESK_DATA_DIR. All coverage gaps remain visible in the saved result without failing a completed sweep. Any run that establishes a broker connection keeps paid fallback capped at 150 credits per sweep. Only explicit TCP refusal at the configured broker host and port, with a current provider balance, permits refill up to 2000 credits across all sweeps in its reset day, recorded separately from analysts' rolling spending while preserving the provider reserve plus their full allowance. An accepted TCP connection, API-handshake timeout or other startup outcome keeps the ordinary cap. Before every paid request above 150, a plain TCP check must explicitly refuse; otherwise paid spending ends for the run and remaining paid work is deferred until the next run, without an API reconnect. Status records the mode, stop reason and credits spent. Checks send no API traffic and close immediately. Priority covers benchmarks, holdings and open ideas (pending or live, including option underlyings), plus the latest weekly plan. Benchmarks precede holdings, then ideas and plan candidates, then the most stale. Conflicting duplicate session dates are rejected; identical duplicates are collapsed. Reaching that cap leaves visible deferrals without failing the job. The shell job also fails on timeout or sweep errors. --watchlist selects only routed private Favorites members (optionally intersected with --symbols), skips account subscriptions and uses separate collect-bars-watchlist status/log evidence. An explicit settled --through supports prior-session backfills during the next session; it cannot publish an unsettled close. Default daily collection also includes routed Favorites without changing themes. No orders.`);
} else {
  try {
    const accepted = new Set(["--dry-run", "--watchlist", "--limit", "--symbols", "--from", "--through"]);
    for (let i = 0; i < args.length; i++) { if (!accepted.has(args[i]!)) throw new Error("Unknown collector argument; use --help."); if (!["--dry-run", "--watchlist"].includes(args[i]!) && (!args[++i] || args[i]!.startsWith("--"))) throw new Error("Missing collector argument; use --help."); }
    const result = await collectBars({ dryRun: args.includes("--dry-run"), watchlist: args.includes("--watchlist"), ...(value("--limit") ? { limit: Number(value("--limit")) } : {}), ...(value("--symbols") ? { symbols: value("--symbols")!.split(",") } : {}), ...(value("--from") ? { from: value("--from") } : {}), ...(value("--through") ? { through: value("--through") } : {}) });
    console.log(JSON.stringify(result, null, 2));
    if ("summary" in result) {
      console.log(result.summary);
      // Coverage gaps remain in the saved result; the sweep itself completed.
    } else {
      console.log("Dry runs do not check credentials; real collection needs IBKR or a MarketData key.");
      console.log(`Daily bar collection preview includes ${result.estimate.symbols} symbols through ${result.through}; no data was collected.`);
    }
  } catch { console.error("Bar collection failed; check arguments, source setup and copied-data permissions. Credentials withheld."); process.exitCode = politeExitCode(); }
}
