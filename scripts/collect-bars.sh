#!/usr/bin/env bash
# Plain data job, not an agent prompt. Daily schedule: weekdays 23:52 local time, after 17:00 America/New_York.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
desk_require_timeout
export DESK_IBKR_CLIENT_ID="${DESK_IBKR_CLIENT_ID:-2}"
# With no MarketData key and a broker that is off or refuses the connection, a sweep can only
# report zero symbols. A key, or a broker that answers or cannot be proven absent, runs as before.
if [[ " $* " != *" --help "* && " $* " != *" --dry-run "* ]]; then
  source_check=0
  bun -e 'import { secret } from "./src/config"; import { probeBrokerEndpoint } from "./src/data/broker-endpoint"; if (!secret("MARKETDATA_API_TOKEN") && ["refused", "off"].includes(await probeBrokerEndpoint().then(r => r.status, () => "off"))) process.exit(3);' >/dev/null 2>&1 || source_check=$?
  if [[ "$source_check" == 3 ]]; then
    echo "No price source is configured: set MARKETDATA_API_TOKEN in the desk's .env file or run an IBKR gateway (docs/setup.md)."
    exit 2
  fi
fi
# Same per-job overlap convention as run-job.sh, separate lock and no edits to that runner.
log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"
exec 9>"$log_dir/job-collect-bars.lock"
if desk_flock_fd 9; then
  :
else
  code=$?
  if [[ "$code" == 75 ]]; then
    echo "Daily bar collection skipped because another sweep is already running."
    exit 0
  fi
  echo "Daily bar collection could not acquire its lock."
  exit "$code"
fi
# Keep previews from overwriting the last real sweep's failure evidence.
log_file="$log_dir/collect-bars.log"
if [[ " $* " == *" --watchlist "* ]]; then log_file="$log_dir/collect-bars-watchlist.log"; fi
if [[ " $* " == *" --dry-run "* ]]; then log_file="$log_dir/collect-bars-preview.log"; fi
# Keep the detailed private log off the tile; return one readable final sentence.
set +e
# A full free fallback sweep is paced at ten seconds per symbol. Keep it
# bounded with room for network latency and other readers on the shared gate,
# allowing the whole universe to finish rather than leaving a rotating tail.
"$DESK_TIMEOUT_BIN" 6h bun run --silent scripts/collect-bars.ts "$@" >"$log_file" 2>&1
code=$?
set -e
if [[ "$code" == 124 ]]; then
  summary="Daily bar collection timed out after 6 hours; see the private collection log."
  echo "$summary" >>"$log_file"
elif [[ "$code" == 0 || "$code" == 1 ]]; then
  summary=$(tail -n 1 "$log_file")
  if [[ " $* " == *" --help "* ]]; then
    cat "$log_file"
    exit "$code"
  fi
  if [[ "$summary" != "Daily bars updated "* && "$summary" != "Daily bar collection preview "* && "$summary" != "Bar collection failed;"* ]]; then
    summary="Daily bar collection failed without a result; see the private collection log."
    echo "$summary" >>"$log_file"
    code=1
  fi
else
  summary="Daily bar collection failed with exit $code; see the private collection log."
  echo "$summary" >>"$log_file"
fi
# Older collectors used exit 1 for completed sweeps with new coverage gaps.
# Preserve their evidence without turning a finding into a failed schedule.
if [[ "$code" == 1 && "$summary" == "Daily bars updated "* ]]; then code=0; fi
# Only the ordinary, completed nightly full sweep captures an observation. An
# explicit batch/backfill, watchlist, help or preview is not that sweep.
# A crash/timeout cannot capture.
if [[ "$#" == 0 && ( "$code" == 0 || "$code" == 1 ) && "$summary" == "Daily bars updated "* ]]; then
  capture_log="$log_dir/collect-bars-theme-strength.log"
  capture_result="$log_dir/collect-bars-theme-strength.result"
  (
    umask 077
    if "$DESK_TIMEOUT_BIN" 5m bun scripts/capture-theme-strength.ts >"$capture_log" 2>&1; then
      printf '%s\n' "Theme strength capture completed; see the private capture log for its saved or unchanged session. Collection exit $code is unchanged." >"$capture_result"
    else
      capture_code=$?
      printf '%s\n' "Theme strength capture failed with exit $capture_code; see the private capture log. Collection exit $code is unchanged." >"$capture_result"
    fi
  ) || printf '%s\n' "Theme strength capture result could not be written; collection exit $code is unchanged." >&2
  # The index funds' distributions behind the weekly comparison's dividend-adjusted headline:
  # two small requests a night; a failure keeps the saved record and never changes the collection exit.
  dist_log="$log_dir/collect-bars-fund-distributions.log"
  dist_result="$log_dir/collect-bars-fund-distributions.result"
  (
    umask 077
    if "$DESK_TIMEOUT_BIN" 5m bun scripts/fund-distributions.ts >"$dist_log" 2>&1; then
      if grep -Fqx "Fund distributions skipped because Yahoo Finance is off." "$dist_log"; then
        printf '%s\n' "Fund distributions skipped because Yahoo Finance is off. Collection exit $code is unchanged." >"$dist_result"
      else
        printf '%s\n' "Fund distributions saved; see the private log. Collection exit $code is unchanged." >"$dist_result"
      fi
    else
      dist_code=$?
      printf '%s\n' "Fund distributions fetch failed with exit $dist_code; the saved record is kept. Collection exit $code is unchanged." >"$dist_result"
    fi
  ) || printf '%s\n' "Fund distributions result could not be written; collection exit $code is unchanged." >&2
fi
printf '%s\n' "$summary"
exit "$code"
