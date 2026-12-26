#!/usr/bin/env bash
# Run one background job (jobs/<name>.md) headless with only the desk tools and web search, and leave
# its log in <dataDir>/logs. This one command is the whole contract with any scheduler: the systemd
# user timer example in ops/systemd. Jobs write notes and ideas; interactive sessions
# start from them.
set -euo pipefail
cd "$(dirname "$0")/.."

job="${1:?usage: run-job.sh <job-name> [dated-context-file]}"
job="${job#jobs/}"; job="${job%.md}"
[[ "$job" =~ ^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)?$ ]] || { echo "invalid job name" >&2; exit 1; }
context="${2:-}"
[[ $# -le 2 && ( -z "$context" || -f "$context" ) ]] || { echo "invalid job context" >&2; exit 1; }
job_key="${job//\//-}"
# Check rows run concurrently, each writer followed by its reviewer. Their frozen
# context filenames are runner-created; unrelated invocations keep their normal lock.
if [[ "$job" == why-check || "$job" == why-review ]]; then
  [[ -n "$context" ]] || { echo "price check requires a frozen context" >&2; exit 1; }
  context_key=$(basename "$context" | tr -c 'a-zA-Z0-9._-' '-')
  job_key="$job_key-$context_key"
fi
routed=0
[[ "$job" != reply && "$job" != price-alert ]] || routed=1
[[ "$routed" != 1 ]] || umask 077
# A Coplora shell schedule says which engine it would launch now (COPLORA_ENGINE: codex while Codex has
# room, claude while it is out); without an explicit DESK_JOB_ENGINE the job follows it.
coplora_engine="${COPLORA_ENGINE:-}"
# A board under an older name sets the same variable under that name (coplora.aliases in the private settings).
[[ -n "$coplora_engine" ]] || coplora_engine=$(PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH" bun -e 'import { boardVariable } from "./src/config"; console.log(boardVariable("ENGINE") ?? "")' 2>/dev/null) || coplora_engine=""
[[ "$coplora_engine" == codex || "$coplora_engine" == claude ]] || coplora_engine=""
if [[ -n "$coplora_engine" && -z "${DESK_JOB_ENGINE:-}" ]]; then
  export DESK_JOB_ENGINE="$coplora_engine"
  # A model from the other engine's family is replaced; Claude's short names (opus, sonnet) stay Claude.
  if [[ "$coplora_engine" == claude ]]; then
    case "${DESK_JOB_MODEL:-}" in claude-*|opus*|sonnet*|haiku*|fable*) ;; *) export DESK_JOB_MODEL=claude-sonnet-5-5 ;; esac
  else
    [[ "${DESK_JOB_MODEL:-}" == gpt-* ]] || export DESK_JOB_MODEL=gpt-6.1-sol
  fi
  export DESK_JOB_EFFORT="${DESK_JOB_EFFORT:-high}"
elif [[ "$coplora_engine" == claude && "${DESK_JOB_ENGINE:-}" == codex && "${DESK_JOB_LIMIT_EXIT:-}" != 4 ]]; then
  # Coplora knows Codex is out, so an explicit Codex choice would only hit the limit; routed callers (exit 4) keep their own fallback.
  export DESK_JOB_ENGINE=claude
  [[ "${DESK_JOB_MODEL:-}" == claude-* ]] || export DESK_JOB_MODEL=claude-sonnet-5-5
  export DESK_JOB_EFFORT="${DESK_JOB_EFFORT:-high}"
fi
if [[ "$job" == personas/wildcard ]]; then
  # Keep wildcard logs attributable to their configured model.
  model_key=$(printf '%s' "${DESK_JOB_MODEL:-default}" | tr -c 'a-zA-Z0-9._-' '-')
  job_key="$job_key-$model_key"
fi
[ -f "jobs/$job.md" ] || { echo "no such job: jobs/$job.md" >&2; exit 1; }

if [[ "$job" == premarket ]]; then
  ny_time=$(TZ=America/New_York date +%H:%M)
  if [[ "$ny_time" > "09:29" ]]; then
    echo "skipped: premarket started late ($ny_time New York)"
    exit 0
  fi
fi

# Schedulers start with a bare environment; agent CLIs and bun live in the user's local bin. The Codex CLI is a
# Node script, and node may only be on fnm's default alias, which a scheduler started at boot never sees.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.local/share/fnm/aliases/default/bin:$PATH"
# shellcheck source=ops/shell-env.sh
source ops/shell-env.sh
desk_require_flock
# Jobs use agent subscription authentication and a separate broker client id.
# Choose a distinct DESK_IBKR_CLIENT_ID if another session already uses the example default.
# A gateway's address goes with its key: left behind, Claude Code would send the stored Anthropic login to it.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL OPENAI_API_KEY CODEX_API_KEY
export DESK_IBKR_CLIENT_ID="${DESK_IBKR_CLIENT_ID:-2}"
# Config paths and secret() inputs: forward names/references, never credential values in argv.
desk_env='["DESK_DATA_DIR","DESK_ENV_FILE","OML_DIR","DESK_IBKR_CLIENT_ID","MARKETDATA_API_TOKEN","IBKR_TWS_HOST","IBKR_TWS_PORT","FLEX_TOKEN","FLEX_QUERY_ID","FLEX_TRADES_QUERY_ID","FRED_API_KEY","SEC_USER_AGENT","OWNER_ADDRESSES","X_BEARER_TOKEN"]'

log_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}/logs"
mkdir -p "$log_dir"

# One run per job at a time; OpenCode has a 40-minute cap, other engines 55.
exec 9>"$log_dir/job-$job_key.lock"
desk_flock_fd 9 || {
  lock_code=$?
  [[ "$lock_code" == 75 ]] || exit "$lock_code"
  echo "job $job is already running" >&2; exit 0
}

log=$(desk_mktemp "$log_dir/job-$job_key-$(date -u +%Y-%m-%dT%H-%M-%S)-XXXXXX.log")
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
engine="${DESK_JOB_ENGINE:-claude}"
telegram_meta="${DESK_TELEGRAM_RUN_META:-}"
morning_route_id="${DESK_MORNING_ROUTE_ID:-}"
unset DESK_TELEGRAM_RUN_META DESK_MORNING_ROUTE_ID
# Replies have a short, bounded wait and a machine-readable final answer. Other jobs retain
# their original engine caps, formats and terminal output.
engine_cap=55m
[[ "$engine" != opencode ]] || engine_cap=40m
reply_args=()
reply_images=()
reply_end=()
if [[ "$routed" == 1 ]]; then
  engine_cap="$(bun run --silent src/telegram-runtime.ts reply-minutes)m"
  [[ -n "$context" ]] || { echo "reply requires a context file" >&2; exit 1; }
  if [[ "$engine" == codex ]]; then reply_args=(--output-last-message "$log.answer"); fi
  if [[ "$engine" == opencode ]]; then reply_args=(--format json --file "$context"); reply_end=(--); fi
  bun scripts/job-reply.ts images "$context" >"$log.images"
  while IFS= read -r -d '' image; do reply_images+=("$image"); done <"$log.images"
  rm -- "$log.images"
  for image in ${reply_images[@]+"${reply_images[@]}"}; do
    if [[ "$engine" == codex ]]; then reply_args+=(--image "$image"); fi
    if [[ "$engine" == opencode ]]; then reply_args+=(--file "$image"); fi
  done
fi
data_dir="${DESK_DATA_DIR:-$HOME/.oml-desk}"
draft="$data_dir/job-drafts/${log##*/}"
limit_info=""
completion=""
published_notes="[]"
# Snapshot only usage totals; never read note bodies or record environment.
# The "before" snapshot travels to record_run as one argv string, and Linux caps a single
# argument at 128 KiB. A per-note mtime map would pass that cap once there are
# well over a thousand notes, and every run record would fail to append. Keep this payload small.
snapshot='import {existsSync,readFileSync,appendFileSync,realpathSync} from "node:fs";
import {dirname,join} from "node:path";
const dir=process.argv[1];
function snapshot(bytes) {
  let credits=0,unknown=0;
  let ledger=existsSync(dir+"/logs/marketdata.jsonl")?readFileSync(dir+"/logs/marketdata.jsonl"):Buffer.alloc(0);
  if (bytes!==undefined) {
    if (!Number.isSafeInteger(bytes)||bytes<0||bytes>ledger.length) throw new Error("invalid starting ledger offset");
    ledger=ledger.subarray(0,bytes);
  }
  for (const line of ledger.toString().split("\n").filter(Boolean)) {
    try { const r=JSON.parse(line); if (!r.reserved) { if (typeof r.consumed==="number") credits+=r.consumed; else unknown++; } } catch { unknown++; }
  }
  return {credits,unknown,shared:realpathSync(dir+"/logs")!==join(realpathSync(dir),"logs")};
}'
before=$(bun -e "$snapshot
  const evidence=process.argv[2]==='angles'&&process.argv[3]?join(dirname(process.argv[3]),'evidence.json'):'';
  let a=snapshot();
  if (evidence) {
    try { const bytes=JSON.parse(readFileSync(evidence,'utf8')).ledgerBytes; if (bytes===undefined) throw new Error('missing starting ledger offset'); a=snapshot(bytes); }
    catch { a.creditReason='Angles starting ledger offset is unavailable.'; }
  }
  console.log(JSON.stringify(a));" "${DESK_DATA_DIR:-$HOME/.oml-desk}" "$job" "$context")
record_run() {
  status=$?
  trap '' TERM INT
  engine_runner="${engine_runner:-$(jobs -p)}"
  if [[ -n "${engine_runner:-}" ]]; then
    kill -TERM "$engine_runner" 2>/dev/null || true
    wait "$engine_runner" 2>/dev/null || true
  fi
  desk_flock_run 0 0 "$log_dir/runs.lock" bun -e "$snapshot
    import {telegramJobEvidence} from './scripts/telegram-evidence';
    const [,,before,job,startedAt,endedAt,engine,model,effort,code,logFile]=process.argv;
    const a=JSON.parse(before),b=snapshot(),exitCode=Number(code);
    const creditReason=a.creditReason||(a.shared||b.shared?'Shared ledger does not identify which job used each credit.':b.unknown!==a.unknown?'MarketData ledger contains unknown debits during this run.':null);
    appendFileSync(dir+'/logs/runs.jsonl',JSON.stringify({job,startedAt,endedAt,engine,model:model||null,effort:effort||null,exitCode,...(process.argv[15]==='limit'?JSON.parse(process.argv[11]||'{}'):{}),outcome:process.argv[15]|| (exitCode===4?'limit':exitCode===124?'timeout':exitCode===3?'alert':exitCode===0?'ok':'failed'),logFile,marketDataCredits:creditReason?null:b.credits-a.credits,...(creditReason?{marketDataCreditsReason:creditReason}:{}),notePaths:JSON.parse(process.argv[12]||'[]'),...((job==='reply'||job==='price-alert')?telegramJobEvidence(process.argv[13],dir+'/logs/'+logFile,engine):{}),...(job==='morning'&&/^[a-f0-9-]{36}$/.test(process.argv[14]||'')?{morningRouteId:process.argv[14]}:{})})+'\n');" \
    "${DESK_DATA_DIR:-$HOME/.oml-desk}" "$before" "$job" "$started_at" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$engine" "${DESK_JOB_MODEL:-}" "$([[ "$engine" == codex ]] && printf '%s' "${DESK_JOB_EFFORT:-high}" || { [[ "$engine" != claude ]] || printf '%s' "${DESK_JOB_EFFORT:-}"; })" "$status" "${log##*/}" "$limit_info" "$published_notes" "$telegram_meta" "$morning_route_id" "$completion" \
    2>/dev/null || echo "warning: unable to append job run record" >&2
  [[ -z "${opencode_home:-}" ]] || rm -rf "$opencode_home" || true
  exit "$status"
}
trap record_run EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Price-watch claims and publication are keyed by invocation id, normally this run's log name.
invocation="${log##*/}"
if [[ "$job" == newswatch ]]; then
  watch_origin=manual
  [[ "${DESK_PRICE_WATCH_SCHEDULED:-}" != 1 ]] || watch_origin=scheduled
  (umask 077; bun scripts/price-watch.ts poll "$invocation" "$started_at" "$watch_origin" >"$log.watch")
  [[ -n "$context" ]] || context="$log.watch"
  # Start the model only for new holding news, a 5% move or a due agreed-price alarm (scripts/newswatch-gate.ts).
  # A skip writes no note and advances the gate's "since"; a gate failure runs the model as before.
  gate=$(umask 077; bun scripts/newswatch-gate.ts check "$invocation" "$log.gate" 2>>"$log") \
    || gate="run: the gate itself failed, so the model runs as before"
  printf 'newswatch gate %s\n' "$gate" | tee -a "$log"
  if [[ "$gate" == skip:* ]]; then
    bun scripts/newswatch-gate.ts advance skip "$log.gate.state" || echo "warning: newswatch gate state not advanced" >&2
    completion=skipped
    exit 0
  fi
  if [[ -s "$log.gate" ]]; then
    (umask 077; { cat "$log.gate"; echo; cat "$context"; } >"$log.context")
    context="$log.context"
  fi
fi
if [[ "$job" == why-read ]]; then
  gate=$(umask 077; desk_flock_run 30 0 "$log_dir/leaders-state.lock" bun scripts/why-read.ts check "$log.why-read" 2>>"$log")
  printf 'why-read gate %s\n' "$gate" | tee -a "$log"
  if [[ "$gate" == skip:* ]]; then
    completion=skipped
    exit 0
  fi
  context="$log.why-read"
fi
bun run --silent ops/job-run.ts prepare "$draft" "$invocation" "$job" "$context"
if [[ "$job" == why-check || "$job" == why-review ]]; then
  # A price check that cannot read the agreements, desk view, warning signs, weekly page or state summary
  # would finish as done on guesses. Copy the draft once more (a store may have been mid-write), then fail
  # the run with one line in its log and on the flag's morning stage; the check stays open for the next night.
  if ! state_fault=$(bun run --silent ops/job-run.ts check-state "$draft" 2>&1); then
    draft="$draft-retry"
    bun run --silent ops/job-run.ts prepare "$draft" "$invocation" "$job" "$context"
    if ! state_fault=$(bun run --silent ops/job-run.ts check-state "$draft" 2>&1); then
      state_fault="${state_fault:-desk state unreadable}"
      printf 'failed before the model started, after one retry: %s\n' "$state_fault" | tee -a "$log" >&2
      desk_flock_run 30 0 "$log_dir/leaders-state.lock" bun scripts/why-check.ts fail "$job" "$context" "$state_fault" >>"$log" 2>&1 \
        || echo "warning: price-check failure not recorded on the flag" >>"$log"
      exit 1
    fi
  fi
fi

zai_search_instruction="For z.ai web research, issue one request at a time and await its response (never parallel or batch searches); use an honest oml-desk identity and at least 10 seconds between requests to the same host; on 403, 429, 1302, or a block/captcha page, record a gap and stop requests to that source for this run without retrying. Honour Retry-After before any later run."
prompt="$(cat "jobs/$job.md")"
# Installation-only lines for a public brief live in the private data directory; headless jobs cannot read it themselves.
overlay="$data_dir/private/jobs/$job.md"
[[ ! -f "$overlay" ]] || prompt="$prompt

$(cat "$overlay")"
# Codex appends stdin to its prompt, avoiding argv limits for frozen evidence.
exec 8</dev/null
if [[ -n "$context" ]]; then
  if [[ "$engine" == codex ]]; then exec 8<"$context"
  elif [[ "$routed" != 1 || "$engine" != opencode ]]; then prompt="$(cat "$context")

$prompt"; fi
fi
if [[ ( "$engine" == codex || "$engine" == claude && -n "${DESK_JOB_EFFORT:-}" ) && ( -n "$context" || "$job" == personas/* ) ]]; then
  effort_label="${DESK_JOB_EFFORT:-high}"
  if [[ "$effort_label" == default ]]; then effort_label='model default (no override)'; fi
  prompt="Configured reasoning effort: $effort_label.

$prompt"
fi

case "$engine" in
  codex)
    effort_args=()
    if [[ "${DESK_JOB_EFFORT:-high}" != default ]]; then
      effort_args=(-c "model_reasoning_effort=\"${DESK_JOB_EFFORT:-high}\"")
    fi
    bash ops/run-engine.sh "$engine_cap" codex exec --ignore-user-config --ephemeral --sandbox read-only \
      ${effort_args[@]+"${effort_args[@]}"} ${reply_args[@]+"${reply_args[@]}"} \
      -c 'features={shell_tool=false,plugins=false,apps=false,multi_agent=false}' -c 'web_search="live"' \
      -c "mcp_servers={desk={command=\"bun\",tool_timeout_sec=1800,default_tools_approval_mode=\"approve\",args=[\"run\",\"--silent\",\"ops/job-run.ts\",\"serve\",\"$draft\"],env_vars=$desk_env}}" \
      ${DESK_JOB_MODEL:+--model "$DESK_JOB_MODEL"} "${DESK_JOB_MODEL:+Configured agent: Codex / $DESK_JOB_MODEL. Use this exact label in every log_idea model field.

}$prompt" <&8 >"$log" 2>&1 &
    ;;
  opencode)
    variant_args=()
    if [[ "$routed" == 1 && -n "${DESK_JOB_EFFORT:-}" && "$DESK_JOB_EFFORT" != default ]]; then variant_args=(--variant "$DESK_JOB_EFFORT"); fi
    : "${DESK_JOB_MODEL:?set DESK_JOB_MODEL to provider/model for OpenCode}"
    opencode_home=$(mktemp -d)
    ZAI_API_KEY="${ZAI_API_KEY:-$(bun -e 'import {readFileSync} from "node:fs"; import {homedir} from "node:os"; try { const key=JSON.parse(readFileSync((process.env.XDG_DATA_HOME||homedir()+"/.local/share")+"/opencode/auth.json","utf8")).zai?.key; if(typeof key!=="string"||!key) process.exit(1); process.stdout.write(key); } catch { process.exit(1); }')}" \
    XDG_CONFIG_HOME="$opencode_home" OPENCODE_TEST_HOME="$opencode_home" OPENCODE_CONFIG= OPENCODE_CONFIG_DIR= \
      OPENCODE_DISABLE_PROJECT_CONFIG=true OPENCODE_DISABLE_CLAUDE_CODE=true OPENCODE_ENABLE_EXA=false OPENCODE_ENABLE_PARALLEL=false \
      OPENCODE_CONFIG_CONTENT="$(bun -e 'console.log(JSON.stringify({share:"disabled",autoupdate:false,instructions:[process.cwd()+"/AGENTS.md"],default_agent:"desk",agent:{desk:{mode:"primary",prompt:"You are the owners market research partner. Follow the desk brief and job prompt."}},tools:{websearch:false,webfetch:false},permission:{"*":"deny","desk_*":"allow","zai_search_*":"allow","zai_reader_*":"allow",websearch:"deny",webfetch:"deny"},provider:{zai:{options:{baseURL:"https://api.z.ai/api/coding/paas/v4"}}},mcp:{zai_search:{type:"remote",url:"https://api.z.ai/api/mcp/web_search_prime/mcp",oauth:false,timeout:180000,headers:{Authorization:"Bearer {env:ZAI_API_KEY}"}},zai_reader:{type:"remote",url:"https://api.z.ai/api/mcp/web_reader/mcp",oauth:false,timeout:180000,headers:{Authorization:"Bearer {env:ZAI_API_KEY}"}},desk:{type:"local",command:["bun","run","--silent","ops/job-run.ts","serve",process.argv[2]],cwd:process.cwd(),timeout:1800000,environment:Object.fromEntries(JSON.parse(process.argv[1]).filter(n=>process.env[n]!==undefined).map(n=>[n,"{env:"+n+"}"]))}}}))' "$desk_env" "$draft")" \
      bash ops/run-engine.sh "$engine_cap" opencode run --pure --model "$DESK_JOB_MODEL" ${variant_args[@]+"${variant_args[@]}"} ${reply_args[@]+"${reply_args[@]}"} ${reply_end[@]+"${reply_end[@]}"} "Configured agent: OpenCode / $DESK_JOB_MODEL. Use this exact label in every log_idea model field.
$zai_search_instruction

$prompt" </dev/null >"$log" 2>&1 &
    ;;
  claude)
    effort_args=()
    if [[ -n "${DESK_JOB_EFFORT:-}" && "$DESK_JOB_EFFORT" != default ]]; then
      effort_args=(--effort "$DESK_JOB_EFFORT")
    fi
    claude_format=text
    [[ "$job" != personas/wildcard && "$routed" != 1 ]] || claude_format=json
    glm_instruction=""
    [[ "${DESK_JOB_MODEL:-}" != glm-* ]] || glm_instruction="$zai_search_instruction"$'\n\n'
    claude_prompt="${DESK_JOB_MODEL:+Configured agent: Claude / $DESK_JOB_MODEL. Use this exact label in every log_idea model field.

}$glm_instruction$prompt"
    claude_prompt_args=(-p "$claude_prompt")
    exec 8<&0
    if [[ -n "$context" ]]; then
      # Dated captures exceed the OS limit for a single argv string; Claude reads stdin.
      claude_prompt_args=(-p)
      exec 8<<<"$claude_prompt"
    fi
    if [[ "$routed" == 1 && ${#reply_images[@]} -gt 0 ]]; then
      # Claude accepts native image blocks on its JSON input stream, not path text.
      claude_prompt_args=(-p --input-format stream-json --verbose)
      claude_format=stream-json
      exec 8< <(bun scripts/job-reply.ts claude-input "$context" <<<"$claude_prompt")
    fi
    desk_gates=background
    if [[ "$job" == reply ]] && bun -e '
      const context = await Bun.file(process.argv[1]).json();
      process.exit((context.kind === undefined || context.kind === "owner_reply") &&
        Array.isArray(context.newMessages) && context.newMessages.some(message => message?.direction === "in") ? 0 : 1);
    ' "$context"; then
      desk_gates=reply
    fi
    DESK_GATES="$desk_gates" bash ops/run-engine.sh "$engine_cap" bash scripts/claude-job.sh "${claude_prompt_args[@]}" \
      --mcp-config "$(bun -e 'import {readFileSync} from "node:fs"; const cfg=JSON.parse(readFileSync(".mcp.json","utf8")); cfg.mcpServers.desk.args=["run","--silent","ops/job-run.ts","serve",process.argv[2]]; cfg.mcpServers.desk.env={...cfg.mcpServers.desk.env,...Object.fromEntries(JSON.parse(process.argv[1]).filter(n=>process.env[n]!==undefined).map(n=>[n,"${"+n+"}"]))}; console.log(JSON.stringify(cfg));' "$desk_env" "$draft")" --strict-mcp-config \
      --allowedTools "mcp__desk" "WebSearch" "WebFetch" \
      ${DESK_JOB_MODEL:+--model "$DESK_JOB_MODEL"} \
      ${effort_args[@]+"${effort_args[@]}"} --output-format "$claude_format" <&8 >"$log" 2>&1 &
    ;;
  *) echo "unknown job engine (expected claude, codex or opencode)" >&2; exit 1 ;;
esac
engine_runner=$!
status=0
wait "$engine_runner" || status=$?
engine_runner=""
# Limit messages can have a successful CLI exit (Claude); timeout/signals retain their own codes.
if [[ "$status" != 124 && "$status" != 130 && "$status" != 143 && "$status" != 137 ]]; then
  limit_info=$(bun run --silent ops/job-run.ts limit "$log" "$engine")
  if [[ -n "$limit_info" ]]; then
    echo "limit: $engine (${DESK_JOB_MODEL:-default}); drafts retained"; completion=limit
    # Telegram children request exit 4 for fallback routing; scheduled limits still exit 0.
    if [[ "${DESK_JOB_LIMIT_EXIT:-}" == 4 ]]; then exit 4; fi
    exit 0
  fi
fi
[[ "$status" != 3 && "$status" != 4 ]] || status=1 # Reserved for a completed ALERT or recognized engine limit.
(( status == 0 )) || exit "$status"

if [[ "$routed" == 1 ]]; then
  last_reply=$(bun scripts/job-reply.ts "$engine" "$log")
elif [[ "$engine" == claude && "$job" == personas/wildcard ]]; then
  last_reply=$(bun -e 'import {readFileSync} from "node:fs"; const result=JSON.parse(readFileSync(process.argv[1],"utf8")); if(result.is_error) process.exit(1); console.log(String(result.result??"").trim().split("\n").filter(s=>s.trim()).at(-1)??"");' "$log")
else
# A price-check model sometimes adds a closing sentence after its hand-off, so its last hand-off line counts.
last_reply=$(awk -v job="$job" 'NF { last = $0 } (job == "why-check" && /^WHY_CHECK: /) || (job == "why-review" && /^WHY_REVIEW: /) { hit = $0 } END { print (hit != "" ? hit : last) }' "$log")
fi
published_notes=$(desk_flock_run 2 75 "$log_dir/jobs-publish.lock" bun run --silent ops/job-run.ts publish "$draft" "$data_dir") || {
  publish_code=$?
  if [[ "$publish_code" == 75 ]]; then
    echo "Publication skipped: another publisher holds the lock; drafts retained."
    completion=busy; published_notes="[]"; exit 0
  fi
  exit "$publish_code"
}
if [[ "$job" == why-read ]]; then
  desk_flock_run 30 0 "$log_dir/leaders-state.lock" bun scripts/why-read.ts complete "$log.why-read" "$published_notes" "$last_reply" >>"$log"
fi
if [[ "$job" == why-check || "$job" == why-review ]]; then
  desk_flock_run 30 0 "$log_dir/leaders-state.lock" bun scripts/why-check.ts complete "$job" "$context" "$published_notes" "$last_reply" >>"$log"
fi
if [[ "$job" == newswatch ]]; then
  bun scripts/price-watch.ts complete "$invocation" >/dev/null
  # Only a published run moves the gate on; failed and limited runs leave its news and 5% steps for the next run.
  bun scripts/newswatch-gate.ts advance run "$log.gate.state" || echo "warning: newswatch gate state not advanced" >&2
fi
if [[ "$routed" == 1 ]]; then
  printf '%s\n' "$last_reply"
  exit 0
fi
if [[ "$last_reply" == ALERT:* ]]; then
  # The finished board terminal is the alert view; include only this run's published notes.
  bun -e 'import {readFileSync} from "node:fs"; import {join} from "node:path";
    const bodies=JSON.parse(process.argv[2]).map(file=>readFileSync(join(process.argv[1],file),"utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trimEnd());
    if (bodies.length) process.stdout.write(bodies.join("\n\n")+"\n");' "$data_dir" "$published_notes" 2>/dev/null \
    || printf '%s\n' 'Note text could not be shown.'
  printf '%s\n' "$last_reply"
  completion=alert
  exit 0
fi

echo "done: $log"
