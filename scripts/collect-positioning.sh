#!/usr/bin/env bash
# Private research only. The installation chooses when each pass runs.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
desk_require_timeout
log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"
exec 9>"$log_dir/job-collect-positioning.lock"
if desk_flock_fd 9; then :; else
  code=$?
  if [[ "$code" == 75 ]]; then exit 0; fi
  exit "$code"
fi
# Each stored name is appended at once; after a timeout the next run skips what is stored.
"$DESK_TIMEOUT_BIN" 100m bun scripts/collect-positioning.ts "$@" >"$log_dir/collect-positioning.log" 2>&1
