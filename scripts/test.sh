#!/bin/sh
set -eu

# Bun's default child environment comes from startup, so export isolation before
# starting the runner. Keep HOME unchanged for the rest of the test dependencies.
# Give this run and its descendants a private temporary directory. Keep HTTP
# state in its own child because the preload resets it between test files.
scratch=$(mktemp -d "${TMPDIR:-/tmp}/oml-test-XXXXXX")
TMPDIR=$(CDPATH= cd -- "$scratch" && pwd -P)
export TMPDIR TEMP="$TMPDIR" TMP="$TMPDIR"
export SYNTHETIC_PROFILE_ROOT="$TMPDIR"
DESK_HTTP_STATE_DIR=$(mktemp -d "$TMPDIR/http-XXXXXX")
export DESK_HTTP_STATE_DIR
export DESK_HTTP_PACE_MS=0
# Long-lived X readers must use this tree, never the installed release.
DESK_RELEASE_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
export DESK_RELEASE_ROOT
exec bun test "$@"
