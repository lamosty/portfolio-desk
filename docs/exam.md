# Mistake exam

The exam replays private past conversations against the released desk instructions.
It tests judgment and tool use on frozen evidence, without live research or owner delivery.

Before running it, the installation must provide a released runtime containing the desk
server, instructions, dependencies and exam scripts. Its directory must use the
`.desk-runtime/<release>` layout expected by the runner; a fresh clone does not create this
release tree. Run these commands from that released runtime. A checkout invocation instead
requires an installation-managed `.desk-runtime/current` link to a released copy.

```sh
bun scripts/exam.ts run --dry-run
bun scripts/exam.ts run --case synthetic-id
bun scripts/exam.ts run --if-changed
```

Repeat `--case` to select several cases in the same daily run. A unique case-name prefix
is accepted. With no selection, the runner uses every frozen case.

Private packs live in `~/.oml-desk/exam/cases/<id>.json`. Each has `id`, `asOf`, a one-line
`complaint`, ordered `turns` (`role`, `text`, optional `at`), unchanged `mustDo`, `mustNot`
and optional `judgeNotes`, plus `captures` (`name`, `arguments`, `response`). Responses use
the MCP result shape. Keep provenance beside the captures. Do not commit owner words,
private captures or results. All exam directories must be mode 0700 and files mode 0600.

The private `desk.config.json` requires `lead`, the lead's full Coplora conversation link.
The old `lead` key in `exam/config.json` is rejected. In `exam/config.json`,
optional `agent` and `judge` objects contain `engine`, `model` and `effort`. The agent defaults
to the three reply settings in an installed `desk-telegram.service` user unit; no configuration
default is guessed. A portable installation without that unit must supply `agent` explicitly.
Supported tested engines are Claude and Codex. The judge is Codex,
defaulting to `gpt-6-astra` at `xhigh`. The judge sees the requirements, historical turns,
anonymous answer and ordered tool calls, without the tested model's selection or usage.

When the Codex judge stops on its subscription usage limit (its trace carries Codex's "You've
hit your usage limit." error), the optional `judgeFallback` judge runs once for that case into
`<case>/judge-fallback/`. It must be Claude and defaults to `opus` at `high`. Any other judge
failure stays an error. `run.json` records which judge ran, and `score.md` names the cases the
fallback judged.

The runner uses `scripts/eval.sh exam-engine` and `ops/run-engine.sh`: a fresh temporary
working directory per answer/judge, subscription authentication and disabled web/shell tools.
Codex, and Claude Code when `CLAUDE_CODE_OAUTH_TOKEN` is set, also get an empty settings folder, and
Codex is told to leave your skills out, so your global instructions, skills and account address stay
out of the request ([evaluation](evaluation.md)).
The request still names the answer's folder, whose path usually holds your user name.
Claude replay uses explicit settings isolation rather than `--safe-mode`, which hides even
explicit replay MCPs. Its streamed initialization must confirm both replay servers and only
replay tools; otherwise the process is stopped and the run is incomplete, not a desk failure.
Only frozen desk and Coplora replay MCP servers are attached to the answering agent. Tool
schemas come from the released desk, with captured Coplora names added. Calls match by name,
then exact arguments or a compatible narrowing of captured arguments. For compatibility,
the matcher ignores declared top-level output-sizing properties on both sides: `limit`,
`offset`, `maxChars`, `detail`, `peek`, `cursor`, `last`, `full`, `fullText`,
`format` and `absolute`. Each tool's released schema determines which of these apply;
an undeclared or nested property is never stripped. The current desk schemas use `limit`,
`offset`, `maxChars`, `detail`, `peek`, `fullText`, `format` and `absolute`. The synthetic
Coplora schemas currently declare no properties, so their arguments retain the existing
matching behavior. Symbols, dates, queries, identifiers, filters and modes still match or
narrow as before. A match that needs presentation normalization is compatible, never exact.
Uncaptured evidence requests return “not captured in this exam case”.

Replay distinguishes **evidence** from **actions**, separately from MCP client permissions.
An explicit `readOnlyHint: true` marks evidence. Otherwise, the replay-local rules are:

- Desk `log_idea`, `write_note` and `confirm_earnings` are actions. Every other desk tool
  supplies evidence, including `bet_card`, `wild_list` and `price_watch`: saving incidental
  live state does not make their result cease to be evidence. `readOnlyHint: false` does
  not override this rule.
- Coplora `read`, `list`, `search`, `activity`, `instructions_read` and `changes` supply
  evidence. `topic` supplies evidence only with identity arguments (`host`, `engine`,
  `id`, `installationId`) or none. Any other argument makes it an action. Every other
  Coplora name is an action.

Actions return “Recorded in the exam replay with no live effect.”, even with new
arguments or a captured historical response. One exception keeps the replay honest: a
desk buy or add sent to `log_idea` without `check`, `review` and `verdict` gets the live
tool's check-pair refusal as an error, using the same rule and wording, because a live
session meets that refusal. Notes cannot be verified in a replay, so naming them is enough. Historical action responses are never returned.
The ordered trace records their arguments and acknowledgement, but they never count as
uncaptured evidence or improve the evidence denominator. No replay call has live effects.

The answering agent gets what a real lead gets: the installation's instruction layers, then
`CLAUDE.md` with its `AGENTS.md` import expanded, then `jobs/reply.md`. Optional `layers` in
`exam/config.json` lists those layers as absolute `.md` paths in the order the installation
composes them (Coplora: global, host, then project rules). They are read at run time, saved with
the run's briefs and count toward the `--if-changed` check. Without them the exam grades an
agent that never saw the installation's hard rules.

The answering agent's instructions also include an inventory of captured evidence calls, with
tool name, arguments and capture time; no action names, arguments or responses are listed.
Only tools available in the replay catalog qualify; native shell/file tools from historical
transcripts are never listed.
Repeated name/arguments are deduplicated, showing the last capture time. The inventory is
bounded to 80 rows and a 12,000-character content budget plus an omission marker; argument
strings are truncated at 240 characters and argument displays at 700 characters. Missing
times and truncation are explicit. It states that only listed calls have frozen results;
presentation variations and existing narrowing remain available.

Frozen `whats_new` JSON passes through the current `compactWhatsNew` export unless the
call requests `detail: true`, matching the live tool. `peek` never advances a live cursor.
Each projection records its code, flags and character counts before/after in the ordered
trace and answer's `run.json`. The permitted schema upgrades add missing `priceWatch.delivery`
and `priceWatch.deliveryErrors` as empty arrays, and missing `alarmDelivery` and `alarmReads`
sections with empty unresolved rows. Alarm sections carry incomplete status and an explicit
missing-capture warning, so empty replay rows never certify historical delivery. Legacy
open idea rows missing `createdAt` copy a string from `at`, `created` or `created_at` when
present, recording `added for current schema: openIdeas.ideas[].createdAt = from <field>`
once per source field. Without a creation field they receive an empty string, meaning
unknown creation time; price dates and future event dates are never substituted. Other
additions record `added for current schema: <path> = empty` once per path, including
`openIdeas.ideas[].createdAt`. Upgrades apply in memory, including detail
responses; frozen files stay unchanged. Existing malformed sections are not repaired.
Any other incompatible historical shape is a harness failure, with no judge or judgment score.
Only evidence calls count for validity. A case with no delivered captured evidence result,
or with more than half its evidence calls uncaptured, is invalid before judging. Exactly
half uncaptured is allowed when at least one captured result was delivered. An answer with
zero calls or only action acknowledgements is invalid. Run records retain total calls,
evidence calls, delivered captured evidence calls and every uncaptured evidence request.
The judge marks a requirement that depends on evidence replay could not deliver as unclear,
rather than fail.

Schedules must invoke the installation's released copy, not assume that a checkout has
been deployed. Replace this example release path with the installed runtime:

```sh
# Saturday full run
bun /absolute/installation/.desk-runtime/release-id/scripts/exam.ts run
# Daily cheap change check
bun /absolute/installation/.desk-runtime/release-id/scripts/exam.ts run --if-changed
```

Unchanged files exit before loading packs or starting tools/models. There is no daily
exam timer. Both commands share the once-per-day gate, so put the weekly full run first
on Saturday if both checks fire that day. A checkout invocation also reads instructions
from its released current copy; a release invocation uses its own runtime.

Results, prompts, calls, answers, judge lines, usage and timings remain under
`~/.oml-desk/exam/runs/<timestamp>/`. Every requirement receives pass, fail or unclear;
any failure fails the case, including any must-not violation. Invalid judge output makes
that case invalid. The private `score.md` (mode 0600) reports results, evidence for failed
lines and changes since the previous completed run. Invalid cases have reasons and never
count as fails. One message carries the score's private path; it goes to the `watchTriage`
conversation when the private settings name a valid one, and otherwise to the configured lead. The exam never writes desk notes: those also feed the site, `whats_new` and Morning
inputs. It sends nothing to the owner, Telegram or phone.

Durable state consumes the desk calendar day before any model starts. Each model
start and lead send has an fsynced intent before its effect. An uncertain effect
is never automatically retried, including after a crash. An abandoned lock requires inspection;
the runner never clears it itself. A dry run starts and writes nothing. `--if-changed` exits
quietly when the released `AGENTS.md`, `CLAUDE.md`, `.claude/**`, `src/server.ts`,
`src/tools.ts`, every file under `src/tools/` and the configured instruction layers match the last completed run. Additions and removals count as changes.
Job briefs remain part of the saved instructions but do not trigger the change check.
A run is fully handled when all cases have an outcome, its private score is saved and the
lead send is acknowledged. It sets the baseline even when some or all cases are invalid
because of replay, engine or judge errors. This never retries their uncertain effects.
Unfinished score persistence or lead delivery leaves the old baseline intact.

`bun scripts/exam.ts rejudge <absolute run folder>` repeats only the judge step of an earlier
run, with the same Codex-then-fallback chain, on each case whose saved answer completed and
whose replay coverage was valid. Each case gets a new `judge-rejudge-<n>/` folder; earlier
judge folders are never overwritten. Cases without a completed answer keep their original
invalid reason. It writes `score-rejudged.md` (then `score-rejudged-<n>.md`) beside the run and
sends one message with its path to the same conversation. It never reruns answers and leaves the daily state alone.
