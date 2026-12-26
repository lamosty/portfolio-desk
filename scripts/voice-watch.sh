#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"

collector_status=0
bun scripts/collect-voices.ts || collector_status=$?
unread=$(bun scripts/collect-voices.ts --unread)
if (( unread == 0 )); then
  exit "$collector_status"
fi

output=$(DESK_JOB_ENGINE=claude DESK_JOB_MODEL=claude-sonnet-5-5 DESK_JOB_EFFORT=high bash scripts/run-job.sh voice-watch)
alert=${output##*$'\n'}
if [[ "$alert" == 'ALERT: '* ]]; then
  # run-job prints the published note body before the terminal alert line.
  note=${output%$'\n'*}
  if [[ "$note" == "$output" || "$note" == 'Note text could not be shown.' || -z "$note" ]]; then
    echo "Watched voice alert has no published note." >&2
    exit 1
  fi
  printf '%s\n\n%s' "$alert" "$note" | bun -e '
    let message = "";
    let bytes = 0;
    for (const character of await Bun.stdin.text()) {
      bytes += Buffer.byteLength(character);
      if (bytes >= 3500) break;
      message += character;
    }
    process.stdout.write(message);
  ' | bun scripts/job-notify.ts
fi
exit "$collector_status"
