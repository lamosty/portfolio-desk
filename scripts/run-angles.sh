#!/usr/bin/env bash
# The Angles run: eight lenses, a judge and a review, each a visible Coplora conversation,
# writing the weekly page. scripts/angles.ts does the work; this keeps one run at a time.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
data="${DESK_DATA_DIR:-$HOME/.oml-desk}"
mkdir -p "$data/logs"
exec 9>"$data/logs/angles.lock"
desk_flock_fd 9 || { echo 'angles is already running' >&2; exit 1; }
exec bun run --silent scripts/angles.ts "$@"
