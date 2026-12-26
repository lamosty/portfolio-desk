#!/usr/bin/env bash
# Own one engine process group, including MCP servers and CLI children.
set -euo pipefail
cap="${1:?usage: run-engine.sh <timeout> <engine> <arguments...>}"
shift
# shellcheck source=ops/shell-env.sh
source "$(dirname "$0")/shell-env.sh"
desk_require_timeout
desk_require_setsid
pid=""
cleanup() {
  status=$?
  trap - EXIT
  trap '' TERM INT
  pid="${pid:-$(jobs -p)}"
  if [[ -n "$pid" ]]; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    # Allow graceful shutdown, then remove even children which ignored SIGTERM.
    for _ in {1..10}; do
      kill -0 -- "-$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
# Timeout signals a waiting shell, so an uncooperative CLI still returns 124.
# An ordinary CLI failure (including 137) retains its own exit code.
desk_exec_setsid "$DESK_TIMEOUT_BIN" --foreground --signal=USR1 "$cap" bash -c \
  'trap "exit 124" USR1; "$@" <&0 & wait $!' _ "$@" <&0 &
pid=$!
wait "$pid"
