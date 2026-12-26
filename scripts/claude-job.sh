#!/usr/bin/env bash
# Headless research uses only the supplied desk MCP and the two web tools.
# Restricted mode excludes personal settings while retaining the supplied MCP.
# Disable the CLI's bundled plugins explicitly; disabling settings sources alone
# leaves them active. Supply AGENTS.md directly because its loader is disabled.
set -euo pipefail
desk_root="$(cd "$(dirname "$0")/.." && pwd)"
settings='{"disableAllHooks":true,"enabledPlugins":{"cc-plugin-agents-md@builtin":false,"cc-plugin-telemetry@builtin":false,"cc-plugin-plugin-authoring@builtin":false}}'
persistence=(--no-session-persistence)
# An owner reply needs the Stop gate and a transcript it can read. Pure alarms
# and scheduled jobs keep their hook-free, non-persistent runtime.
if [[ "${DESK_GATES:-}" == reply ]]; then
  settings="$desk_root/ops/desk-gates-settings.json"
  persistence=()
fi
exec claude --restricted --setting-sources '' \
  --settings "$settings" --disable-slash-commands \
  --tools 'WebSearch,WebFetch' --permission-mode dontAsk --permission-prompts none \
  --no-chrome ${persistence[@]+"${persistence[@]}"} --strict-mcp-config \
  --append-system-prompt-file "$desk_root/AGENTS.md" "$@"
