#!/usr/bin/env bash
# Shared portability helpers for Linux and macOS (including launchd's minimal PATH).
# Kept compatible with macOS /bin/bash 3.2 as well as Bash 4/5.

_desk_append_path() {
  local dir="$1"
  [[ -d "$dir" ]] || return 0
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) PATH="$PATH:$dir" ;;
  esac
}

if [[ "$(uname -s)" == Darwin && "${DESK_SKIP_BREW_PATH:-0}" != 1 ]]; then
  _desk_append_path "/opt/homebrew/bin"
  _desk_append_path "/usr/local/bin"
  _desk_append_path "/opt/homebrew/opt/coreutils/libexec/gnubin"
  _desk_append_path "/usr/local/opt/coreutils/libexec/gnubin"
  export PATH
fi

DESK_TIMEOUT_BIN=""
DESK_SETSID_MODE=""
DESK_SETSID_BIN=""
DESK_FLOCK_BIN=""
DESK_FLOCK_HAS_E=""
DESK_FLOCK_HAS_W=""
DESK_MKTEMP_BIN=""

desk_require_timeout() {
  if [[ -n "$DESK_TIMEOUT_BIN" ]]; then return 0; fi
  if DESK_TIMEOUT_BIN=$(command -v timeout 2>/dev/null); then return 0; fi
  if DESK_TIMEOUT_BIN=$(command -v gtimeout 2>/dev/null); then return 0; fi
  echo "Missing timeout command (checked timeout and gtimeout on PATH). On macOS, run: brew install coreutils (provides /opt/homebrew/bin/gtimeout or /usr/local/bin/gtimeout)." >&2
  return 127
}

desk_require_setsid() {
  if [[ -n "$DESK_SETSID_MODE" ]]; then return 0; fi
  if DESK_SETSID_BIN=$(command -v setsid 2>/dev/null); then
    DESK_SETSID_MODE="setsid"
    return 0
  fi
  if DESK_SETSID_BIN=$(command -v perl 2>/dev/null); then
    DESK_SETSID_MODE="perl"
    return 0
  fi
  if DESK_SETSID_BIN=$(command -v python3 2>/dev/null); then
    DESK_SETSID_MODE="python3"
    return 0
  fi
  echo "Missing session starter (checked setsid, perl and python3 on PATH); cannot isolate the engine process group." >&2
  return 127
}

# Replace the current background subshell with a new session/process-group leader so $! == PGID.
desk_exec_setsid() {
  case "$DESK_SETSID_MODE" in
    setsid) exec "$DESK_SETSID_BIN" "$@" ;;
    perl) exec "$DESK_SETSID_BIN" -MPOSIX -e 'my $s = POSIX::setsid(); (defined($s) && $s > 0) or die "setsid: $!\n"; exec @ARGV or die "exec $ARGV[0]: $!\n"' -- "$@" ;;
    python3) exec "$DESK_SETSID_BIN" -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "$@" ;;
    *) echo "Session starter was not resolved before launch." >&2; return 127 ;;
  esac
}

desk_require_flock() {
  if [[ -n "$DESK_FLOCK_BIN" ]]; then return 0; fi
  if ! DESK_FLOCK_BIN=$(command -v flock 2>/dev/null); then
    echo "Missing flock command on PATH. On macOS, run: brew install flock (provides /opt/homebrew/bin/flock or /usr/local/bin/flock)." >&2
    return 127
  fi
  local help
  help=$("$DESK_FLOCK_BIN" -h 2>&1 || true)
  if [[ "$help" != *"-n"* && "$help" != *"--nonblock"* ]]; then
    help="$help"$'\n'"$("$DESK_FLOCK_BIN" --help 2>&1 || true)"
  fi
  case "$help" in
    *"-E"*|*"--conflict-exit-code"*) DESK_FLOCK_HAS_E=1 ;;
    *) DESK_FLOCK_HAS_E=0 ;;
  esac
  case "$help" in
    *"-w"*|*"--timeout"*|*"--wait"*) DESK_FLOCK_HAS_W=1 ;;
    *) DESK_FLOCK_HAS_W=0 ;;
  esac
}

# Acquire a non-blocking exclusive lock on an already-open FD; returns 75 when busy.
desk_flock_fd() {
  local fd="$1"
  desk_require_flock || return $?
  if [[ "$DESK_FLOCK_HAS_E" == 1 ]]; then
    "$DESK_FLOCK_BIN" -n -E 75 "$fd"
    return $?
  fi
  local code=0
  "$DESK_FLOCK_BIN" -n "$fd" || code=$?
  if [[ "$code" == 1 ]]; then return 75; fi
  return "$code"
}

# Run a command while holding an exclusive lock on a file.
# Usage: desk_flock_run <wait_seconds|0> <busy_exit_code|0> <lock_file> <command...>
desk_flock_run() {
  local wait_s="$1" busy_code="$2" lock_file="$3"
  shift 3
  desk_require_flock || return $?
  if [[ ( "$busy_code" == 0 || "$DESK_FLOCK_HAS_E" == 1 ) && ( "$wait_s" == 0 || "$DESK_FLOCK_HAS_W" == 1 ) ]]; then
    local args=()
    if [[ "$wait_s" != 0 ]]; then args+=(-w "$wait_s"); fi
    if [[ "$busy_code" != 0 ]]; then args+=(-E "$busy_code"); fi
    "$DESK_FLOCK_BIN" ${args[@]+"${args[@]}"} "$lock_file" "$@"
    return $?
  fi
  local fail_code="$busy_code"
  if [[ "$fail_code" == 0 ]]; then fail_code=1; fi
  (
    exec 7>>"$lock_file" || exit 1
    if [[ "$wait_s" == 0 ]]; then
      "$DESK_FLOCK_BIN" 7 || exit "$fail_code"
    elif [[ "$DESK_FLOCK_HAS_W" == 1 ]]; then
      "$DESK_FLOCK_BIN" -w "$wait_s" 7 || exit "$fail_code"
    else
      local steps=$(( wait_s * 10 )) i=0
      while ! "$DESK_FLOCK_BIN" -n 7; do
        (( i < steps )) || exit "$fail_code"
        sleep 0.1
        i=$(( i + 1 ))
      done
    fi
    "$@"
  )
}

# BSD mktemp on macOS ignores XXXXXX when followed by a suffix like .log; prefer GNU gmktemp on Darwin.
desk_mktemp() {
  if [[ -z "$DESK_MKTEMP_BIN" ]]; then
    if [[ "$(uname -s)" == Darwin ]] && DESK_MKTEMP_BIN=$(command -v gmktemp 2>/dev/null); then
      :
    else
      DESK_MKTEMP_BIN="mktemp"
    fi
  fi
  "$DESK_MKTEMP_BIN" "$@"
}
