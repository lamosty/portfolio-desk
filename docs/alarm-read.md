# Delivered-alarm reading (source integration; not installed)

An adopted Telegram listener can queue one reply turn for each delivered agreed alarm
message. Several packets in that message remain one turn. It uses the existing listener
lock, active-answer slot, reply runner, job draft/publication boundary, process cleanup,
reply deadline and rolling hourly cap. Serialization covers this Telegram chat only;
other Coplora sessions may overlap.

## Adoption and compatibility

Only listener startup, after its lock/startup checks, creates the private admission
generation. The listener explicitly passes that capability to alarm delivery. The
existing durable `terminal` / `delivered` receipt then carries the generation, chat and
exact packets alongside transport acceptance. Importing fresh MCP, producer or read
modules does not adopt anything. A current/pinned older listener passes no capability
and behaves as before. Historical accepted receipts and uncertain holds are excluded;
there is no historical journal migration.

The shared journal has no new record kind. Existing replay readers and the X archive
barrier are unchanged. The new private `telegram/alarm-reads.json` stores its admission
and queue/status records; only the listener writes it under its existing lock. It uses
owned, real paths, exclusive temporary files, file fsync, atomic rename and directory
fsync. A queued record retains the complete alarm beyond the forty-message preview.

Reconciliation is idempotent by batch/chat/Telegram message ID. Acceptance can survive
failed transcript repair and still enqueue exactly once. A claimed turn interrupted before preparation gets one fixed interrupted completion
reply, without repeating generation. A prepared answer with no delivery intent can be
sent once after restart without a model attempt. An interrupted send intent becomes
uncertain and is never resent automatically. Prepared text and known accepted message
IDs remain retained.
An ambiguous send is not retried. Accepted read delivery is persisted before its
auxiliary transcript append.

## Conversation and authority

An active answer finishes first. Genuine pending owner messages take the next burst
and can carry the queued alarm in that same reply context. Otherwise the context is
explicitly machine-only. Only genuine messages in this Telegram chat advance owner
activity, including order commands; bots, other chats and machine alarms do not. The
ten-minute flag describes that Telegram activity, not presence in another application.

Machine evidence is separate from owner messages, with no consent witnesses in a
machine-only context. Runner-owned draft provenance is checked against the claimed
private queue record. Publication rejects machine-only consent/owner-decision fields,
owner-origin/interactive ideas and interactive or Owner-mode notes. Genuine owner
messages retain the ordinary owner-reply path. There is no Book-write MCP tool; the
alarm brief requires Book-first research, background notes and Book proposals only.

The brief requires a call, likely cause from primary news/configured X/market evidence,
exact proposed orders and invalidation where warranted, under 200 words. The listener
rejects an overlong read. It delivers beneath the accepted alarm with Telegram reply
parameters. Preparation has no invented overnight firing window: the accepted alarm
already exists. Quiet-mode notification eligibility is checked separately at delivery;
a new explicit owner message remains answerable. The hourly cap completes a queued read with a fixed no-read line beneath the alarm,
without launching a model or expanding the cap; no new schedule, probe, service or checker is introduced.

## Usage routing contract

Known Claude five-hour room and the existing weekly/near-full guards route Claude
`opus` first, preserving applicable existing Claude effort. Unknown/stale or short
Claude routes Codex `gpt-6-astra` with `xhigh` only when the Astra adapter proves room.
Subscription allowance or existing Codex credits are authorized; there is no free-use
or tariff claim, purchase or cap expansion.

`DESK_TELEGRAM_ASTRA_USAGE_READER` is optional and mirrors the existing bounded executable
Claude-reader seam: one executable, no arguments, at most 16 KiB stdout, ignored stderr,
15-second process-group bound, cancellation and short validated-read reuse. Its sanitized
JSON contract is:

```json
{
  "source": "codex-astra-adapter-v1",
  "collectedAt": "2027-02-10T15:03:00Z",
  "readAt": "2027-02-10T15:03:01Z",
  "applicability": {
    "model": "gpt-6-astra",
    "effort": "xhigh",
    "entitlement": "subscription-or-existing-credits",
    "limitIds": ["installation-verified-applicable-bucket"]
  },
  "windows": [{
    "limitId": "installation-verified-applicable-bucket",
    "usedPercent": 50,
    "resetsAt": "2027-02-10T18:00:00Z"
  }]
}
```

This is an adapter contract, not a claim that the installation mapping exists. Every
applicable bucket must be mapped and the entitlement established by the installation;
raw quota percentages do not establish Astra entitlement or next-run fit. Samples
older than the existing fifteen-minute collection guard or one-minute read guard,
future/reversed timestamps, malformed windows and already-passed resets are unknown.
No identity fields are retained. ISO sample/reset timestamps are required here. Cached
provider milliseconds/epoch-second values need explicit conversion by an adapter,
and a passed reset never proves refreshed capacity.

The supported deployment source is fresh `GET /api/hosts/{configuredHost}/codex-usage`
with existing tools-grant/login against the already-connected App Server. It may make
a live provider quota read but creates no model turn/restart. Read-grant is insufficient.
Do not use the Board endpoint, which also wakes the scheduler. No authentication, HTTP
wiring or provider reads are implemented or tested here. Mapping, entitlement, freshness
and deployed runtime adoption require separate installation proof before enabling it.

Both confirmed short returns exactly `no read, usage is short`. Any remaining unknown
without an available route returns exactly `No read: usage couldn't be checked. Reply
here to get one.` These terminate the turn, never wait indefinitely. A finished verified
Claude usage-limit attempt is recorded and fully reaped before applying that same
Astra decision. A verified post-launch Astra usage limit uses the same short/unknown
matrix and never authorizes another attempt. Capacity, raw exit codes and generic
process failures are not usage-limit proof. Runner-owned exact terminal classification
and matching attempt evidence establish the distinction.

## Status visibility and validation limits

Queue status, prepared text and failure reasons remain inspectable in the private
queue file. The strictly read-only `whats_new.alarmReads` handoff first lists every
unresolved read compactly: id, kind, acceptance time, delivery state, what is
outstanding, and each original alarm's symbol, kind and level in `evidence`.
The full record is one call away with `whats_new`, `detail:true`, `peek:true` and
the returned `since`, including its fixed completion line and original alarm text,
observed prices and times.

Only when the compact response exceeds its protected parts plus 50,000 UTF-8 bytes may the oldest
reads be omitted. The reserved catch-up floors are 8 notes, 8 logged ideas, 10 open ideas,
all chapter titles/paths, bought/sold names and upcoming holding earnings. `projection.alarmReads` reports total, returned and omitted counts;
`projection.detail` gives the retrieval pointer. Recent or undated reads have priority ahead of ordinary activity floors; the hard
ceiling can trim them too, with earnings last. Whole owner context and Book first-page
text stay intact, with `projection.overTarget` for an unavoidable context floor.
Peek and non-peek share this compact projection.
It never adopts, creates, acknowledges, resolves or retries a turn. Malformed rows
retain safely readable evidence and declare unknown coverage; unavailable/unsafe
state declares a coverage gap. Chat, admission-generation and filesystem paths
are excluded. Morning and reply briefs retrieve full evidence when needed and
carry the completion line through existing trusted delivery. No new board panel
or alert is added.

Generic failures before sending produce fixed completion replies. Quiet-mode suppression
and definite transport rejection retain an explicit completion line in the critical
handoff. Ambiguous sends retain uncertainty without resending. Listener disk/lock
failures retain the existing visible stop/error path; original alarm retries and durable
delivery incidents retain their existing monitoring. A read delivered before failed
transcript bookkeeping remains accepted in private status, and its transcript is not
automatically repaired by this unit. An owner may ask for a fresh read in a new ordinary
conversation turn; reading the backstop alone never grants replay authority.

Focused invented tests cover actual multi-packet acceptance with failed transcript
repair, no-import/old-receipt adoption, replay compatibility, restart completion/resume/holds, owned-path
checks, routing/time/reset matrices, owner priority and one active runner, evidence
retention, ambiguous sends, fixed cap completion, overnight preparation/quiet delivery, consent and
mode-note rejection, critical summary floors/coverage, and the real routing-to-publication pipeline with stub executables.
The pipeline uses a confined source copy with only its PATH bootstrap substituted;
production source stays unchanged. Kernel seccomp denies sockets in all test children.
No test reads real owner/Book/journal/settings, sends messages or contacts a provider.
