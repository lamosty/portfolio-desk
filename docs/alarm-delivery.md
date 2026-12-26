# Agreed alarm delivery and recovery

The packet remains a one-shot alarm for the original agreement, generation and
threshold. Recovery never creates consent, changes its evidence, extends its
expiry, or executes a trade. Preparation and delivery still check owner input,
mode, current terms and price evidence. Ordinary Telegram replies are unchanged.

## Durable states

The append-only idea journal keeps its existing receipt kinds. Versioned
`preparation`, `delivery_claim` and `terminal` receipts add the recovery metadata;
there is no journal migration or rewriting of old receipts.

| Evidence | Behavior |
| --- | --- |
| No preparation | Eligible work may prepare under the journal lock. |
| Versioned preparation only | Its lease is at most five minutes and never passes the original expiry. After abandonment, a second preparation becomes eligible after 30 seconds, or a third after 120 seconds. |
| Proven no dispatch, or a complete temporary API rejection | At most two additional preparations. Each becomes eligible at the later of the fixed delay and an explicit provider delay. Every attempt checks the original gates again. |
| Dispatch intent without a conclusive result | No automatic resend. A 45-second transport settlement window avoids reporting an ordinary in-flight request as abandoned; afterwards the missing result is uncertain. |
| Timeout, malformed success or missing/invalid message identifier | Uncertain, with no automatic resend. HTTP status alone does not prove rejection. |
| Complete permanent rejection | Undelivered incident, with no automatic resend. |
| Accepted response with a positive integer message identifier | Persist acceptance and exact text before writing the transcript. Repair only the transcript/completion bookkeeping; never send again. |
| Expired, withdrawn, exhausted or otherwise ineligible work | Stop sending and retain the unresolved incident until explicit reconciliation. |
| Unversioned consumed work | Preserve the old hold. Never infer that an old preparation or rejection permits recovery. |

Eligible means allowed, not scheduled. A running Telegram listener still has to process the
alarm before it expires, and nothing in this repository restarts a stopped listener.

Each preparation has a new immutable token. Claiming delivery requires the
latest token for every packet. Reclaiming an abandoned preparation first appends
a terminal fence for the old token in the same locked append. This also blocks a
retained old delivery worker, which understands terminal holds but not tokens.

The finite allowance counts preparations, including abandoned preparation and
model failures. Three preparations are the maximum even if none sent. An API
rejection is retryable only with a complete `ok: false` response and error code
429 or 500–599. Longer retry delays never extend the packet's expiry.
An explicit retry delay must be a nonnegative safe integer number of seconds,
and the resulting millisecond timestamp must remain a safe, valid date. Malformed
or overflowing delays become visible incidents; they are never silently discarded
in favor of an earlier retry.

A failed lock, integrity check, append or receipt write fails visibly. Transport
cannot start without a durably appended intent. After a send, a receipt write
failure leaves an uncertain intent; a running listener is not proof of delivery.
The listener treats exhausted alarm lock acquisition as a failed run while
preserving pending owner input. Cancellation before intent is recorded separately
as proven no dispatch if bounded cleanup succeeds.

Acceptance proves Telegram transport acceptance, not readership. Transcript
entries carry a batch marker. If the process stops after that append but before
its bookkeeping receipt, repair recognizes the marker and does not duplicate
the entry. Corrupt or unwritable bookkeeping remains visible and fails repair.
Before recording completion, alarm repair flushes the transcript file and its
directory. A flush failure retains the accepted primary receipt and pending
bookkeeping; a later repair flushes the retained marker and completes once.
This durability step does not change ordinary Telegram transcript writes.
Alarm repair validates the owned real transcript directory before any append or
chmod. It may create a missing real directory, whose parent entry is also flushed
before completion; symlink directories and transcript files fail without touching
their targets.

## Independent projection and command contract

The complete delivery projection is independent of the last 50 receipt display.
`savedPriceWatch().delivery` exposes packet state and incidents. The independent
command reads the same journal without fetching quotes or evaluating alarms:

```sh
bun scripts/price-delivery-watch.ts --root "$ALARM_STORE"
```

`whats_new.alarmDelivery` is the first-read backstop in default compact,
peek and detail responses. Every unresolved item is first listed as a compact row:
`id`, `symbol`, `kind`, `level` or entry zone, `when`, `delivery` and `outstanding`.
Full records are one call away with `whats_new` using `detail:true`, `peek:true`
and the returned `since`: original observed price/time, expiry, outcome,
recovery/escalation state, full packets and history remain there.

Only when the compact response exceeds its protected parts plus 50,000 UTF-8 bytes may the oldest
rows be omitted. Activity floors reserve 8 notes, 8 logged ideas, 10 open ideas, every
chapter title/path, all bought/sold names and all upcoming holding earnings. `projection.alarmDelivery` reports total, returned and omitted counts;
`projection.detail` gives the retrieval pointer. Recent or undated incidents and those linked to a current critical watch have priority
ahead of ordinary activity floors; the hard ceiling can trim them too, with earnings last.
Whole owner context and Book first-page text are never clipped; an unavoidable context
floor sets `projection.overTarget`.
Known incidents remain alongside an explicit unknown-health error if the journal
has integrity errors or a malformed alarm row. Read projections isolate malformed
rows and retain known incidents; all writes and recovery remain fail-closed.
Morning and owner-initiated Telegram reply briefs tell the
reader to surface this warning. Reads do not acknowledge, retry, resolve or clear
alarm state. The existing non-peek session timestamp update is separate and stays
unchanged.

An optional `--now ISO_INSTANT` makes offline checks repeatable. Default operation
is read-only. `--repair-bookkeeping` explicitly permits accepted-message
bookkeeping repair only. It cannot resend an alarm. Never point fixture commands
at the actual store or use a live alarm as a test.

The JSON contains `asOf`, `closeMonitor`, `delivery`, `incidents`, `route` and
`exitCode`. Every delivery row includes its stable incident identity and
`nativeProxy` state. Accepted bookkeeping work and unresolved delivery incidents
remain visible until repaired or explicitly reconciled. Exit codes are:

| Code | Meaning |
| --- | --- |
| 0 | No current delivery incident and a known calendar. |
| 1 | At least one unresolved incident, including one already escalated. This does not mean a requested bookkeeping/proxy write failed. Inspect its JSON status. |
| 2 | Invalid input, journal/lock/write failure, or unknown monitoring calendar. Health is unknown; never treat this as an empty queue. |

`closeMonitor.dueAt` is the existing US exchange calendar's regular close plus
15 minutes. It follows New York daylight saving and half-days, skips closed
sessions, and reports unsupported calendar years as unknown. `due` stays true
after that time on the same New York date. It is a scheduling seam, not a timer,
and neither creates nor evaluates a closing-price trigger.

## Supported native agent proxy

There is no supported bound plain-shell route to native Coplora topics or sends.
The CLI has no HTTP client, endpoint guess, dynamic adapter loader or native
identity credential. Caller-supplied host, engine, session identifiers or source
headers do not authenticate it. The callback interface in `price-delivery.ts` is
an in-memory source-test seam only.

Both the protocol and mechanical prompt below require installation-verified native
`send` support with `source` omitted, bound to the authenticated native caller and
configured host. If that route is unavailable, do not claim or escalate. Never decode a
coordination cursor, guess environment identity, match lists/names or trust caller-supplied
IDs; there is no forged fallback. Verifying tool support does not prove this proxy's real
same-run binding or replace the labelled topic/readback and delivered-copy proof below.
Do not restart existing sessions.

The supported installation route is a quiet native interval agent schedule in
the desk project, created by its lead with a cheap model, low effort and bounded
approved alarm days/window. That run owns its native caller. It reads the CLI,
uses the actual native tools and reports checked results through:

```sh
bun scripts/price-delivery-watch.ts --root "$ALARM_STORE" --native-proxy-stdin < "$OPERATION_FILE"
```

Input is one JSON object, at most 32 KiB, with a strict operation shape. The CLI
validates incident/token association, capacity and result/readback shapes. It
**cannot authenticate supplied tool outcomes or account binding**. Its output
labels those outcomes as reports from the native proxy. Trust comes from the
reviewed native schedule/run and prompt, never from an echoed identity or an
agent's zero exit code. No source fixture proves that installation trust.

The protocol is sequential:

1. `claim`: `{ "operation": "claim", "incidentId": "...", "topics": [...] }`.
   Supply the fresh complete same-run native topic snapshot, normalized to
   `key`, `title`, `state`, optional `note` and optional `detail`. States are
   `working`, `needs-you`, `parked` or `done`. Duplicate keys are invalid. A
   matching existing key is a conflict; never overwrite it. The command reserves
   capacity under the journal lock, including outstanding/uncertain reservations,
   and returns `proxyOperation.status: "claimed"`, `claimId` and exact `topic`.
   Only that status permits one topic call. `topic_capacity`, `conflicting_topic`,
   `escalation_held` and `already_escalated` do not permit another call.
2. `topic-result`: `{ "operation": "topic-result", "incidentId": "...",
   "claimId": "...", "result": { "ok": true }, "readback": { ... } }`.
   Native `topic` with `ok: true` means **stored in that run's Contents**. Read
   back with same-session `topic` without a key, and supply the actual matching
   key/title/needs-you state/note and detail when returned. Only the matching
   accepted result/readback records `topic_stored`. Missing or conflicting
   evidence records `topic_uncertain` and does not authorize a lead copy.
3. `copy-intent`: `{ "operation": "copy-intent", "incidentId": "...",
   "claimId": "..." }`. After checked topic storage, persist this before the
   native send. Only `copy_claimed` authorizes that one send; retain its
   `copyToken`. After the live support attestation above, call native `send`
   with `source` omitted so the tool binds the actual caller; never supply a
   fallback source. Still supply the lead recipient from private schedule wiring.
4. `copy-result`: `{ "operation": "copy-result", "incidentId": "...",
   "claimId": "...", "copyToken": "...", "result": { ... } }`.
   Preserve the actual bounded native result, including returned correlation
   evidence. `ok: true` without `waiting: true` records `copy_delivered`.
   `waiting: true` takes precedence and records `copy_held`, even with `ok: true`.
   Any other conclusive error or missing/uncertain response records
   `copy_uncertain`. Neither held nor uncertain means delivered or retryable.
5. If no native response exists, report `failure` instead of inventing a result:
   `{ "operation": "failure", "incidentId": "...", "claimId": "...",
   "stage": "topic", "reason": "no_response" }`. For stage `copy`, also
   supply its exact `copyToken`. Allowed reasons are `no_response`, `call_failed`,
   `capacity_changed` and `readback_unavailable`. This retains an uncertain hold
   and permits no automatic contact. An interrupted intent also remains held
   without any failure record.

Native topic acceptance is storage, with **no phone push and no owner-read
receipt**. The owner can see needs-you in the board/phone app when opened. Topics
are per-run Contents; the separately checked lead copy matters. Neither receipt
claims that the owner saw the alarm.

A crash after either durable intent is ambiguous, even if the next process
cannot find its response. Do not repeat the topic or copy. The CLI preserves the
claimed topic, tokens and checked/correlation evidence in its projection. Native
reconciliation may supply a later checked `topic-result` or `copy-result` with
`reconciled: true`; that repairs the evidence without calling the tool again.
An already confirmed result is immutable. Explicit incident resolution retains
the entire history and does not authorize a resend or change owner consent.

## Mechanical proxy prompt template

The lead fills private paths, recipient and permitted days/window outside this
repository. Review the native caller binding and this prompt before enabling it:

> Stop before any claims, topics or copies until the installation has verified
> authenticated omitted-source native send support. Never infer your native ID from a
> cursor, environment, list or name, or supply a fallback source.
>
> You are the quiet alarm monitor in this native run. Use only the configured
> synthetic probe store until its labelled receipt test is approved; afterwards
> use the reviewed alarm store. Run the delivery CLI and read its JSON even on
> exit 1. Exit 2 is an operational failure, not a clean queue. Never infer success
> from your own exit status. Do not fetch prices, replay alarms, change consent,
> execute trades, send Telegram, or edit configuration.
>
> For each unresolved delivery incident that has no escalation intent, read your
> own native Contents using the board's topic tool without a key. Preserve unrelated
> asks and the three-needs-you capacity. Pass that snapshot to the CLI's claim
> operation. Continue only for `claimed`. Recheck native capacity immediately
> before the one topic call; if it changed or conflicts, hold and report the
> problem. Use exactly the returned topic key, title, needs-you state, note and
> detail. Its note must identify the alarm, level, price and time, and say
> “this may not have reached you on Telegram”.
>
> Record the actual native topic result and same-run readback through
> `topic-result`. A stored topic is in this run's Contents; it creates no phone
> push and proves no owner read. Only after `topic_stored`, obtain `copy-intent`.
> Only `copy_claimed` permits one native call of the board's send tool to the privately wired
> desk lead, only after the installation has verified omitted-source support.
> Omit `source` so the tool binds this native caller; keep the privately wired
> recipient explicit and never supply a fallback source. Copy the exact incident
> wording and state the topic is stored, with its native link when returned.
> Record its actual result with `copy-result`.
> Treat `waiting: true` as held and retain its correlation evidence; do not resend.
>
> After an uncertain response or interrupted intent, stop that external action.
> Use native reconciliation or obtain explicit recovery authority before any
> new contact. A matching same-run readback may repair topic evidence without
> another topic write. Do not fabricate results. Leave all unresolved incidents,
> capacity backlog and failed bookkeeping visible, and return the normal changed
> job report to the configured operations recipient. Do not use that report as a substitute
> for the owner's needs-you topic or for the lead copy.

## Compatibility proof and adoption

Compatibility fixtures exercise the baseline decoder and pending/claim code against
synthetic new receipts. Existing kinds decode without becoming
ideas. Consumed keys stay permanently suppressed for that reader; a terminal
fence blocks a stale retained delivery worker after preparation recovery. Old
unversioned preparations and uncertain claims stay held in the new projection.
Accepted receipts are written only after a real-shaped accepted response with a
valid identifier; monitoring/bookkeeping receipts do not invent delivery.

This is safe suppression, not equivalent recovery in an old process. Before any
new records are written live, adopt compatible producer, listener, publication
and read/monitor roles together, stop old workers through the installation's
authorized route, and verify the selected source of each running process. Do not
replay old actual alarms or clear their holds as part of adoption.

The installation must schedule the incident CLI at its morning check **and US close
plus 15 minutes**, using the calendar seam for holidays, half-days and daylight saving.
No pre-existing private job-watch is assumed. Review the quiet native schedule's
invocation, prompt and real caller binding. Prove one accurately labelled synthetic
incident through that supported route, retaining the actual topic result/readback and delivered
lead-copy result. A held send is not a delivered test. Do not claim live delivery
reliability until those checks pass. This unit installs no schedule and adds no
Monday close-trigger evaluator.
