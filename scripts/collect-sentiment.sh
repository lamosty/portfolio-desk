#!/usr/bin/env bash
# Daily at 04:15 local time, after the nightly bar sweep and before the morning read.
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
exec 9>"$log_dir/job-collect-sentiment.lock"
if desk_flock_fd 9; then :; else
  code=$?
  if [[ "$code" == 75 ]]; then echo 'Sentiment collection skipped: already running.'; exit 0; fi
  exit "$code"
fi
set +e
"$DESK_TIMEOUT_BIN" 8m bun scripts/collect-sentiment.ts >"$log_dir/collect-sentiment.log" 2>&1
collection_code=$?
set -e
# Even after a source failure, refresh records from the unchanged saved history.
"$DESK_TIMEOUT_BIN" 5m bun scripts/test-sentiment-record.ts >"$log_dir/sentiment-record.log" 2>&1
if [[ "$collection_code" == 0 ]]; then echo 'Sentiment collection and measured records updated.'
elif [[ "$collection_code" == 2 ]]; then echo 'Sentiment source unavailable; saved readings retained and measured records updated.'
else echo 'Sentiment collector failed; see the private collection log.'; exit "$collection_code"; fi
