#!/usr/bin/env bash
# Private research only. The installation chooses the after-US-close schedule.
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
exec 9>"$log_dir/job-collect-flow.lock"
if desk_flock_fd 9; then :; else
  code=$?
  if [[ "$code" == 75 ]]; then exit 0; fi
  exit "$code"
fi
# The existing provider pacer can take over an hour for 400 one-credit requests.
# Per-name append records survive a timeout; the next run skips completed names.
"$DESK_TIMEOUT_BIN" 80m bun scripts/collect-flow.ts "$@" >"$log_dir/collect-flow.log" 2>&1
