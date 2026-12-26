#!/usr/bin/env bash
# Plain data job, not an agent prompt: refreshes the saved public macro series (docs/jobs.md).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
desk_require_timeout
# Same per-job overlap convention as collect-bars.sh, with its own lock.
log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"
exec 9>"$log_dir/job-collect-macro-series.lock"
if desk_flock_fd 9; then
  :
else
  code=$?
  if [[ "$code" == 75 ]]; then
    echo "Macro series collection skipped because another run is already going."
    exit 0
  fi
  echo "Macro series collection could not acquire its lock."
  exit "$code"
fi
# Keep the detailed private log off the tile; return one readable final sentence.
log_file="$log_dir/collect-macro-series.log"
set +e
# A daily run is about eight paced requests; ten minutes also covers a whole-history backfill.
"$DESK_TIMEOUT_BIN" 10m bun run --silent scripts/collect-macro-series.ts "$@" >"$log_file" 2>&1
code=$?
set -e
if [[ "$code" == 124 ]]; then
  summary="Macro series collection timed out after 10 minutes; see the private collection log."
  echo "$summary" >>"$log_file"
elif [[ "$code" == 0 || "$code" == 1 || "$code" == 2 ]]; then
  summary=$(tail -n 1 "$log_file")
  if [[ "$summary" != "Macro series"* ]]; then
    summary="Macro series collection failed without a result; see the private collection log."
    echo "$summary" >>"$log_file"
    code=1
  fi
else
  summary="Macro series collection failed with exit $code; see the private collection log."
  echo "$summary" >>"$log_file"
fi
printf '%s\n' "$summary"
exit "$code"
