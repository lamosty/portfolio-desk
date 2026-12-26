#!/usr/bin/env bash
# Plain data job, not an agent prompt: refreshes the tape's saved Yahoo daily histories (docs/jobs.md).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
desk_require_timeout
log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"
exec 9>"$log_dir/job-refresh-real-levels.lock"
if desk_flock_fd 9; then
  :
else
  code=$?
  if [[ "$code" == 75 ]]; then
    echo "Real levels refresh skipped because another run is already going."
    exit 0
  fi
  echo "Real levels refresh could not acquire its lock."
  exit "$code"
fi
log_file="$log_dir/refresh-real-levels.log"
set +e
# About 25 requests, one per ten seconds through the shared Yahoo queue: about five minutes.
"$DESK_TIMEOUT_BIN" 15m bun run --silent scripts/refresh-real-levels.ts "$@" >"$log_file" 2>&1
code=$?
set -e
if [[ "$code" == 124 ]]; then
  summary="Real levels refresh timed out after 15 minutes; see the private log."
  echo "$summary" >>"$log_file"
else
  summary=$(tail -n 1 "$log_file")
  if [[ "$summary" != "Real levels"* ]]; then
    summary="Real levels refresh failed without a result (exit $code); see the private log."
    echo "$summary" >>"$log_file"
    [[ "$code" == 0 ]] && code=1
  fi
fi
printf '%s\n' "$summary"
exit "$code"
