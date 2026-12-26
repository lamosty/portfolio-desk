#!/usr/bin/env bash
# Plain data job, not an agent prompt: refreshes the stored daily bitcoin flow series
# (Coinbase premium, perpetual funding and open interest, CME weekly open interest).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
desk_require_timeout
# Same per-job overlap convention as collect-macro-series.sh, with its own lock.
log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"
exec 9>"$log_dir/job-collect-btc-flows.lock"
if desk_flock_fd 9; then
  :
else
  code=$?
  if [[ "$code" == 75 ]]; then
    echo "Bitcoin flow series collection skipped because another run is already going."
    exit 0
  fi
  echo "Bitcoin flow series collection could not acquire its lock."
  exit "$code"
fi
# Keep the detailed private log off the tile; return one readable final sentence.
log_file="$log_dir/collect-btc-flows.log"
set +e
# A daily run is about a dozen paced requests; a backfill from January is about 150 at ten seconds per host,
# with the hosts read side by side, so thirty minutes covers both.
"$DESK_TIMEOUT_BIN" 30m bun run --silent scripts/collect-btc-flows.ts "$@" >"$log_file" 2>&1
code=$?
set -e
if [[ "$code" == 124 ]]; then
  summary="Bitcoin flow series collection timed out after 30 minutes; see the private collection log."
  echo "$summary" >>"$log_file"
elif [[ "$code" == 0 || "$code" == 1 || "$code" == 2 ]]; then
  summary=$(tail -n 1 "$log_file")
  if [[ "$summary" != "Bitcoin flow series"* ]]; then
    summary="Bitcoin flow series collection failed without a result; see the private collection log."
    echo "$summary" >>"$log_file"
    code=1
  fi
else
  summary="Bitcoin flow series collection failed with exit $code; see the private collection log."
  echo "$summary" >>"$log_file"
fi
printf '%s\n' "$summary"
exit "$code"
