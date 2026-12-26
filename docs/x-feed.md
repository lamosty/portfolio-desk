# X feed (optional)

The CLI collectors now enable complete capture: ten originals per paid page and
retweets excluded. Live collection includes replies only for private
`xFeed.replyHandles`, an optional list of unique, case-insensitive usernames that
must also appear in `xFeed.handles`; absent or empty means no live replies.
Changing that list applies to future requests, without re-fetching covered windows.
Excluding replies also excludes the author's own thread continuations.
Article bodies, complete long bodies,
entities, public metrics and video/GIF variants are requested without user
expansions. Article-image and poll expansions are deliberately omitted to bound paid requests; attachment images on primary and referenced posts remain enabled. Both current and legacy long-body names are retained. Referenced-post
bodies alone do not supply their images: the verified request also includes
`referenced_tweets.id.attachments.media_keys`. Quoted and replied-to bodies and media
remain separately attributable. Reader projections preserve an article's sharing-post caption separately from its complete body. Photos are archived with `name=orig`.

Legacy receipts may have omitted image queue entries although the declared keys and
media metadata were retained. Complete collection reconstructs those entries and reuses
captured metadata from other pages. X may return a quoted article's image keys without
its media objects: complete mode then makes that reference's **first primary lookup**,
with no post/user expansions, reserving one post resource at the current tariff. Its
separate receipt retains the full returned post and media. A primary already read or
attempted is never retried automatically. Missing images stop the next paid timeline
page, including when no media object was returned. Recovered image metadata keeps its
own immutable source sequence/digest; native image reads also support reference-only
receipts. Photo views include the explicit original-rendition URL. An audited public-CDN
original can be imported as a separate immutable image source when an older
capture was resized. Previous reader arguments and bytes remain valid; both
captures retain the ordinary 45-day expiry. This imports no posts or charges.

Every successful paid post response is retained in its immutable media-observation
receipt before field validation. A malformed/partial response can therefore be repaired
offline without another paid read. Deleted/unavailable reference errors remain in that
receipt while available original text is retained. Complete-capture mode drains saved
pages' public CDN images before another paid post request and reports partial while
any returned downloadable image remains missing. A payment/credit response stops the
whole invocation, including the remaining accounts. A token-wide refusal also stops the whole run before another account is billed; an account-specific refusal skips that account. Public CDN requests never carry
the API bearer. Limits remain bounded: 20 MiB per image, 30 MiB and 40 image attempts
per invocation; raw API responses are capped at 8 MiB and journal records at 16 MiB.
The older behavior description below applies to library callers that do not enable
complete capture; both installed CLI entry points enable it.

The optional X-only collector stores raw posts for the existing analyst brief. It performs
no market judgment and installs no schedule, daemon or service. Its only spending notice goes to the configured operator lead, once per billing cycle. In the
private `desk.config.json`, `xFeed` has `enabled`, `handles`, optional `listId`, an explicit
`monthlyBudgetUsd`, and `cadenceMinutes`. Absent/disabled settings perform zero collection
or token lookup. Handles are unique, case-insensitive X usernames without `@`, one to 25
accounts in total (a list-only configuration may use an empty handles array); list IDs remain
positive decimal strings. Budget must be finite, positive, at most $1000, with at most four
decimal places. Cadence is a whole number from 5 to 10080 minutes. Owner handles, list ID,
budget and credential are supplied privately, never in public examples or tests.

## Shared spending guard

All paid X dispatches fail closed without `x-feed/private/budget.json` under the
private data directory. This file is separate from feed handles, cadence and the
existing monthly feed budget. Set the owner's latest console reading with:

```sh
bun scripts/x-budget.ts set --spent 12 --balance 25 --cap 50 --auto-recharge off --as-of 2026-10-22T12:00:00+02:00
bun scripts/x-budget.ts status
```

The cycle starts on the day of the month set as `xFeed.billingCycleDay` in the
private `desk.config.json` (1 to 28; the 1st when absent), in the configured desk
time zone; set it to the day the provider's billing cycle starts. Available room is the smaller
of cap minus the console spend and prepaid balance (unless auto-recharge is on),
less gross ledger charges and outstanding holds since that reading. Local and
isolated archive journals are deduplicated by reservation ID; billing discounts
are deliberately ignored. Operator acknowledgement costs stay charged at their
full holds. Concurrent dispatches also share a durable preauthorization ledger;
a process lost before its native reservation is written retains that hold.

The feed reserve is the median regular-feed daily cost over the seven complete
desk calendar days, including zero days, multiplied by 1.2 and the calendar days left
in the cycle. Status prints room, reserve, buffered feed days remaining and this
cycle's one-off spend. One-off/archive work must protect this reserve and the
private cycle archive allowance (initially $10). Only the allowance can be
explicitly overridden, with paired `--archive-allowance-approved-by` and
`--archive-allowance-approved-at` flags; approval is recorded in ordinary words.
Room and feed reserve remain hard limits. Budget and collection bounds remain normal pauses. Unverified prices, provider-request rejection, exhausted prepaid credit and unsafe storage/replay failures exit nonzero. Each ordinary run saves its time, status, stop reason, collected count and last completed collection in the private `x-feed/private/collector-status.json`. `read_x_feed` returns this as `collector` and warns about those failures or a completion older than two hours, naming the missing interval in the configured desk time zone. The first read after upgrading uses the latest saved timeline as legacy coverage evidence until a completed run is recorded. Acknowledgement failures return typed, safe reasons (including the 30-second load deadline and a busy journal), without raw exception text.

Below three buffered feed days, one lead-only notice is attempted per cycle,
with the attempt and transport outcome saved privately. It never uses the phone
or Telegram. X API, public tariff and CDN requests use the shared polite HTTP
transport: machine-wide host pacing happens before paid reservation and the
owned request timer. A protected/suspended account's 403 skips that account;
401, 429 and spend-cap refusals stop the token. No refused account is retried in
that invocation. Archive runs always stop the refused lane.

Set `X_BEARER_TOKEN` in the private env file or process environment. Run
`bun scripts/collect-x.ts` as a one-shot command; repeated invocations are cadence-gated.
Historical collection is a separate, explicit command:
`bun scripts/backfill-x.ts --handles fixture_a,fixture_b --days 7` (replace the
synthetic handles with configured usernames; `--days` accepts 1–7). It ignores
normal cadence only for those names, never refreshes a list, and uses the same
private store, monthly budget, reservation/settlement journal and image archive.
Normal runs never invoke it.

A 60-day archive is armed separately, for example
`bun scripts/backfill-x.ts --handles fixture_a,fixture_b --days 60 --archive-id example-import --max-spend-usd 1`.
Use a fresh, explicit allowance ID and the approved **remaining** history allowance after
any paid sample. History uses full-archive search, includes replies, and shares one
separate persistent cap across all its rounds and restarts; it never increases ordinary
monthly spending. The same allowance ID cannot be reused with a different limit.
Add `--originals-only` to that archive command to exclude replies for that run,
independently of `xFeed.replyHandles`. It uses the ordinary full-archive query and
coverage bookkeeping, keeps quoted context and its conservative expanded-post
charges, and requires the same explicit archive ID and spending allowance. It
does not enable the separate primary-author path below or extend the 60-day limit.
Coverage records completed windows under the requested filter; changing the filter
does not reopen them to acquire previously excluded replies.
Search requests are paced at least 1.05 seconds apart using the shared journal. Small rounds rotate names and retain a verified ID range for each completed page, so
pagination cannot request saved originals again. Full search sends ID bounds alone; X rejects combining them with time bounds. Existing stored quotations also split
request intervals before billing. Known posts by other authors do not fragment a handle's search. Empty search pages may carry a continuation token: it is retained durably without claiming their range complete, then discarded after a positive page restores decreasing ID bounds. Legacy reply-excluding windows do not establish complete coverage. The complete hourly
collector also uses full search and ignores old opaque pagination tokens. Both routes
subtract all stored primary/reference IDs before billing. A pending ordinary window is
cleared only after recorded complete ranges and stored IDs prove its entire frozen
range; its next watermark is the exclusive end boundary, including empty windows. The command stops on payment/credit errors, the next page's worst-case budget,
three stalled image rounds, 5,000 requests or one hour. These bounds can leave a partial
60-day record; the dates in the store remain the coverage evidence.

The exported `runXArchive` also accepts `backfill.archive.primaryAuthorOnly: true`.
It excludes replies and
reposts, requests only the author's own attachment media, and never
buys parent/reference hydration, including for unresolved older sources. Quotes retain
explicitly missing external context. Its distinct batch/response records have separate
filtered coverage and cursors; they cannot clear or advance ordinary collection. Only
paid post IDs and the existing archive allowance/accounting are shared. Ordinary archive
and hourly collection use their own reply policy described above. All collector, MCP, job and web replay runtimes must
adopt compatible source before the first such record is written; older readers refuse
these event types. Pin adoption and historical collection are separate operator actions.

`scripts/archive-x.ts` runs an isolated research archive, with no private feed
configuration changes. Supply `--handle`, `--start` and `--end` as UTC instants,
`--archive-id`, `--max-spend-usd` (at most 10), `--store`, `--export` and
`--pricing` (the saved tariff JSON). Export and pricing paths are required;
there are no dated proof-folder defaults.
It defaults to offline planning; `--execute` explicitly arms paid work.
The handle must have a saved identity. First execution freezes a copy of the live
journal prefix into the separate store, preserving original raw provenance and
copying only that author's own available image files. The live journal is read
under its existing lock and never appended to. Interrupted snapshot copies resume;
later runs use the frozen archive, not a new live snapshot. No live consumer reads
this nested archive, so its extended replay format needs no live release. A future
merge is a separate reviewed operation.

The isolated runner searches `from:HANDLE -is:retweet -is:reply` and separately
`from:HANDLE to:HANDLE -is:retweet`, in adjacent windows of at most 60 days.
Only self-replies pass the second lane's validation. Each lane has separate
coverage and cursors; all saved post IDs split queries before billing. No keyword
filter, referenced-post expansion, user expansion or user lookup is purchased.
The filtered request adds `referenced_tweets,in_reply_to_user_id,conversation_id`
to `post.fields`, with no referenced-post expansion or separate `tweet.fields`
parameter. Before continuing search, one paid page in the latest available
self-reply window must prove parent IDs were returned and its settlement contains
only those primary IDs. The validated raw page and settlement are the durable
receipt. An empty page or missing IDs stops the read; it never triggers a probe
loop. Plain reference fields have been confirmed on a paid primary-only page;
its post-resource settlement included no referenced post or user objects.
Pages bought before this field was requested may have no reference IDs; the export
marks these `referenceIdsStatus: unavailable` rather than claiming no quoted post.
Own attachment media are expanded under the verified $0.005 resource tariff; article text is retained without buying article images or polls. Each request reuses the existing conservative reservation guard.
The research runner paces API requests at least 1.05 seconds apart, with no more
than 250 per rolling 15 minutes. The journal carries that pacing across restarts;
long waits happen outside collector rounds, before a new reservation. Sanitized
HTTP status, validation phase and bounded provider error details (including HTTP
200 errors), plus a bounded response shape without rejected post text or unknown
property names, are retained on failures; an unavailable
transport/body is marked explicitly, and uncertain costs stay reserved.
Archive HTTP provider refusals retain status evidence and return `partial`.
The live collector writes no new provider-stop event into the shared journal;
its status/log reports token-wide sign-in, rate and spending-cap refusals. A
protected-account 403 skips only that account, preserving normal fairness.
Expected findings exit zero. Unsafe successful-response validation, secret, replay or storage failures
remain `unavailable` and nonzero. A completed archive assessment with dated gaps
also exits zero; that status does not certify full coverage.

The offline estimate uses saved count results for the requested handle, exact
queries and frozen range. Without both bases it reports an unavailable estimate
and refuses paid search. Explicit execution can first verify the public tariff
and purchase the two full-range counts at $0.01 each. Durable count reservations
and raw settlements share the allowance with posts. A known 401/403/429 count
refusal is recorded, releases its reservation and exits zero.
`--recover-count-refusals` deliberately clears recorded refusals for another
attempt; successful counts stay cached. Only an unknown count response stays
reserved and cannot be retried. Paginated
counts never trigger additional count purchases. Their covered dates and observed
posting rates yield a labelled estimate for the full range; an empty or invalid
sample stops. An estimate or complete count above the allowance stops before
search. The hard reservation cap still bounds every page if the historical rate
differs. Changed prices stop collection. The default hard ceiling includes both
counts and every returned post, without assuming daily billing discounts.

The export merges cached originals and proved self-replies from the start date
through the latest locally saved post. It prefers long text, keeps quoted author
IDs and text separate (explicitly missing if unavailable), and marks thread
continuations with their replied-to post ID. Own saved image bytes are copied into
`media/` beside the JSONL, with paths on each row; missing files remain explicit.
Raw archive records and exported images are retained independently of the live feed.

The live CLI separately supports `--acknowledge-unknown UUID,UUID` after an
explicit operator decision. Every named live reservation must have no settlement
and no captured response. It records “unknown response, charged at hold” using
extra metadata on the existing `run` event: old readers retain the original full
hold, while new collectors settle exactly that amount without inventing post
IDs, provider receipts or coverage. Validation precedes all writes. Repeating the
same acknowledgement does not charge it twice; new acknowledgements bypass cadence
once so the collector can resume. Archive reservations and captured responses are
refused. Add `--acknowledge-only` to make those acknowledgements under the collector
lock and exit without reading a credential or starting collection.

Live timeline transport failures retain their error kind, elapsed milliseconds,
whether response headers arrived, and the number of response bytes read. On a later
normal invocation, a recorded timeout with no returned response and no captured
response is acknowledged automatically only after one full hour from that failure.
The run result and CLI report the count and full reserved charge. This uses the
same acknowledgement metadata, marked as an automatic timeout recovery; it creates
no post receipt or coverage and leaves cadence and monthly-cap admission unchanged.
Any new request needs another reservation within the existing cap. Response-bearing
failures (including headers with an unread body), other transport errors,
cancellations, legacy holds without transport evidence, and archive requests stay
manual. Repeating recovery cannot charge the original hold again.

After explicit operator approval, `--recover-self-window START/END` and
`--recover-original-window START/END` each acknowledge one unknown request in
exactly that archive, query lane and frozen window. Separately approved windows
must not overlap in date. Each reservation is matched to its own preceding batch,
not the newest batch from the other lane. The
archive journal records the scope and keeps its entire original reservation
charged. The general unknown-response safety rule is unchanged. This run skips
both query lanes in those date intervals, finishes non-overlapping windows, and
then records one retry per failed query with new reservations. Only after those
retries succeed does it finish the healthy opposite lanes deferred for date
overlap. Successful saved IDs are never requested again.
A second failure is recorded and stops the run with the gap's dates; restarting
cannot silently grant another retry. This is an operator recovery, never an
automatic refund or an inferred approval.

`--continue-other-lanes` is an explicitly armed alternative after the operator
instructs lane isolation. A new failure with recorded phase stops its entire
query lane durably, preserving the unknown reservation. Only the other strict
primary-author lane in the same archive can continue past that hold. Ordinary
reads, unfiltered archives and other archive IDs remain blocked. Stopped lanes
and their old recovery retries are never silently restarted. The final result
includes every remaining window as a dated gap.

A mixed-membership self query can return a non-reply and fail closed even though
its reference fields arrived correctly. In that case sanitized response structure
can establish field presence, while a subsequent valid page in the other lane
must establish the primary-only resource settlement. The failed page remains
unsettled and contributes no exported posts. Each lane has a separate one-attempt
reference checkpoint; this does not permit another attempt in a stopped lane.

`bun scripts/price-x-calls.ts --input calls.jsonl --output priced-calls.jsonl --btc-history btc-daily.json`
enriches every call without networking. Rows need a string post ID, ISO date,
asset and call type; optional levels and human verdicts are preserved. Bitcoin
uses the explicitly supplied local `--btc-history` file, and other
symbols use full desk bar histories. S&P 500 and Nasdaq 100 aliases use explicitly
labelled SPY and QQQ ETF proxies; index-point levels are marked non-comparable
with ETF prices, and ambiguous `Nasdaq` stays missing. Exact call-date,
30-day and 90-day UTC calendar dates use daily closes. Weekends, future dates and
absent bars stay missing. No call is discarded or automatically called a hit.

Complete CLI capture checks the public provider tariff before paid work. A changed post,
user, media, poll, article or place price stops collection rather than silently exceeding
the known budget. Expanded posts continue to count conservatively even when the provider
reports a smaller debit under daily deduplication. A prepaid balance is separate and may
briefly go negative according to X's documentation; it is never used as the spending guard.

The journal permits 100,000 records and 512 MiB; before each paid request it requires
room for the raw response, projected page and worst-case image lifecycle records.
Readers use the same sequence bound and a 30-second bounded replay window.

An already purchased sample can be imported through `importCapturedXPage` without a
provider call, with its raw receipt digest, original downloaded bytes and source-bound
checksums. Re-importing the same digest cannot add a duplicate charge or post. A confirmed zero-resource parameter rejection can be reconciled only through an explicit retained 400 receipt and unchanged provider balance; unknown/timeout responses remain reserved. An installer may separately reconcile a retained local pre-dispatch budget refusal; it carries no fabricated provider response and cannot refund an observed API page.

For a no-network preflight on an existing store, append `--dry-run`; this mode alone
accepts `--days 1` through `--days 60`. It loads the journal without repair or append,
never loads a credential, and reports cached lookups, uncovered intervals, first
requests planned per account, conditional request ceilings and the **known post/user**
cost ceiling. It leaves exact request count, exact cost and total-cost ceiling null:
the missing post population is not established offline. The current media, poll and place rates are verified at $0.005 per returned resource before complete capture.
Per-account ceilings are alternatives within the same 96-request run cap, not additive
promises of completed coverage. Pending ordinary collection and unreconciled historical
responses are shown as blockers. A dry-run does not enable a paid 60-day request or
certify completeness. Without an explicit archive ID and separate allowance, paid execution still accepts only 1–7 days.

[X's timeline integration guide](https://docs.x.com/x-api/posts/timelines/integrate)
limits user timelines to the 3,200 most recent posts, or **800 when replies are
excluded**, as the legacy library mode does. Changing the date guard cannot prove
60-day coverage. [Full-archive search](https://docs.x.com/x-api/posts/search/introduction)
can reach older dates, subject to the app's access; that route and the complete
field/media contract require a separately verified sample before a paid full run.

Historical pages use a separate stream. Only a fully
covered import seeds/advances the ordinary high-water mark, preventing the next
cadence from paying for imported posts again. Legacy library-mode backfills require ordinary pending pages or old forward gaps to
catch up first; complete CLI collection can finish them with proven ID coverage.
Stored primary and quoted
post IDs split the requested range into exclusive ID intervals before billing;
each following page moves its upper ID boundary below the preceding page. A
repeat invocation rebuilds the missing intervals rather than re-reading saved
pages. A lost historical response leaves its conservative charge in place and
blocks another backfill of that account pending operator reconciliation.
The existing 120-second/96-request bounds apply, with at most 20 historical
timeline requests per named account; a partial result is not full-week coverage.
The backfill requests normal post metadata and attachment media in each call,
but omits quoted-post and user expansions: expanded posts are separately billed
resources under [X pricing](https://docs.x.com/x-api/getting-started/pricing), and
could re-read an already archived quote. Returned reference IDs and embedded text
remain raw; missing quoted bodies stay explicitly unavailable. Returned media, polls
and places are priced in the same conservative accounting as posts.
The collector uses official X v2 username lookup (cached once), an optional paginated list
refresh at most weekly, and user timelines. It excludes replies/retweets, requests
`post.fields=created_at,note_post,entities,attachments,public_metrics,conversation_id,lang,context_annotations,author_id,possibly_sensitive` and uses exact string
`since_id` values. The SAME timeline call expands `attachments.media_keys`,
`referenced_tweets.id`, `referenced_tweets.id.attachments.media_keys`, and
`attachments.poll_ids`, with `media.fields=url,preview_image_url,type,alt_text,width,height`
and `poll.fields=options,end_datetime,voting_status,duration_minutes`. There is no second
enrichment call for quotes, charts or polls, and no author expansion or billed author lookup.
Quoted authors retain only their returned author ID. The explicitly requested `author_id`
appears in the documented response but is omitted from the current timeline field enum;
this requested contract is retained without a paid spelling probe. Both documented post/tweet include names are validated and retained as returned.
Reference IDs are read from either returned reference spelling, never requested as an
unlisted post field. Missing quoted objects stay explicitly missing; quoted data without
parent reference IDs cannot be attributed or attached by position. Such an unassociated
page stays unavailable with its conservative reservation, without an extra lookup. An
unexpected reference shape/type instead drops only that post context with the fixed
`unsupported_reference` reason; original posts, included post charges and page cursors remain
intact. Included polls are bounded to 40 per response, two to four options with labels up to
256 UTF-16 units and a duration from 1 to 10080 minutes; absent expanded polls stay missing.
Optional long-post text must be a nonempty string of at most 40000 UTF-16 units; invalid
content is rejected without settling its reservation. Original short and long fields remain
unchanged in storage. The reader presents one complete `post.text`, preferring long-post
text when present and otherwise using ordinary text, without duplicate bodies or clipping.
The first batch starts at a fixed 24-hour backfill window ending ten seconds before its
start. Subsequent batches retain the original window/since ID and pagination cursor until
ALL pages complete; failure or budget stop cannot advance past uncollected earlier pages.
A failed member refresh keeps only the previously complete matching-list membership.
Incomplete member pages never become a replacement cache; oversized lists are refused.

As verified on 30 October 2026, [X pricing](https://docs.x.com/x-api/getting-started/pricing)
is $0.005 per returned post, media, poll or place and $0.01 per returned user. Article and default costs remain zero. Complete capture refuses any change to those rates before paid work. Every request reserves its worst-case
bounded resource cost BEFORE the request under an exclusive process lock. Money is recorded
in integer subcents (10000 per dollar), with a UTC calendar-month cap for this collector.
Validated responses settle only their returned resource count. Post pages/cursors commit
before media work; their worst-case reservation remains conservative until the owned media
phase safely settles it, including refused/bounded images. Cancellation, binary-secret or
storage failure retains that reservation; a later safe phase can resolve it. Daily distinct-ID cost is a
separate expected estimate: X calls billing deduplication a soft guarantee, so repeated paid
resources still count against the conservative cap. Each request reserves its requested row count, potential included posts and up to four attachment images per post resource. A 20-row timeline holds 40 posts plus 160 media ($1.00); complete capture uses 10-row pages and holds $0.50. Primary-author 10-row requests hold $0.25; a single-post lookup holds $0.025. Returned media, polls and places settle alongside posts in both the shared guard and monthly/history caps. Older journal entries retain their original tariff and remain readable. Public CDN downloads are
unauthenticated and do not make another X API call. Unknown/timeout/response-loss/crash
charges retain the full reservation, carried conservatively even into later months; they are
never automatically refunded or retried for free. A request near a month boundary reserves
both possible months. Other provider consumers and X's account/billing-cycle limits remain
separate; verify current pricing before enabling paid collection.

Each run has at most 96 requests and 120 seconds; each request has 15 seconds and an 8 MiB
response bound. Post pages contain at most 20 primary posts plus 20 included quoted posts, member pages five; a member refresh
has at most six pages, sufficient for 25 members, first backfill at most 20 pages, later
batches at most 100. Each account gets at most two timeline pages per run. A durable turn
record rotates the next run after the last account started, including after interruption;
an early prolific or slow source cannot repeatedly take the whole run. Exhausted bounds
leave the original window and cursor pending rather than skipping data.

An unavailable lookup or timeline is attempted at most once per account per run/cadence,
keeps its uncertain reservation and records a fixed skip reason and observation time; other
accounts continue. Unfinished two-page slices also make the run partial. CLI summaries expose
only skip counts/reasons, never handles or content; private MCP context shows source-qualified
last observed skips with their attempt times. A later validated timeline clears its earlier
skip. Skipped/partial runs cannot start the trial. Budget, storage, cancellation, overall
post-phase deadline and detected secret failures still stop the whole run. A media-only
deadline after committed post pages does not change their coverage status. No paid failure is retried
immediately or refunded automatically. Redirects are refused and the
CLI reports only fixed status/count/cost fields, never a token, handle, response body or post.
Raw original posts, poster/user ID and retrieval time are deduplicated globally by post ID
and retained in append-only, numbered atomic records under `<dataDir>/x-feed/records/`.
Photos and video/GIF preview images are downloaded only from HTTPS `pbs.twimg.com`, with
no authorization header or redirects. JPEG, PNG and WebP are chosen from bytes, never the
file name or declared type. Files use collector-generated content-hash names under
`<dataDir>/x-feed/media/` (directories 0700/files 0600). They are retained as evidence, never
executed or unpacked. Bounded post pages are fetched and committed for all accounts first;
only then does pruning/media work use the remaining 120-second run budget. Fixed bounds:
40 media candidates/download attempts and 30 MiB/run, five seconds/image and 5 MiB/image.
Least-recently attempted references are tried first, so repeated failed images cannot starve
new charts. Later runs retry nonexpired failed/bounded images from stored URLs without an
X enrichment request; missing metadata stays explicitly unavailable. No failed paid call is
claimed to be absolutely fetch-once or free to retry. Collection status describes post
coverage ONLY; `mediaUnavailable` separately counts missing images.

Saved references expire after 45 days from their recorded save time (legacy references use
the genuine recorded source observation time), never file mtime. Oldest eligible files are
removed only with source-hash/expiry proof and matching private regular single-link inode;
foreign files are never removed. Every expired reference remains explicit and is never
automatically downloaded again. Shared bytes remain while any fresh saved reference uses
them. Private `xFeed.permanentImageRetentionHandles` optionally lists case-insensitive
usernames without `@` whose saved image evidence should never expire. The list is independent
of followed handles; absent or empty preserves the 45-day rule. It follows the author recorded
in each validated timeline source, including its article/reference images and earlier/original
image variants. A protected saved reference also keeps shared bytes needed by other sources.
Adding an author does not revive expired references or recover deleted files. Raw posts,
source records and ledger entries are retained. A finite guard of 10000
files/8 GiB stops downloads truthfully when full; it never evicts younger evidence. Raw
includes/media/polls/quoted originals stay source-bound. Stored readers perform no X refetch.
The reader projects one full quoted body and source link, never attributes quoted words to
the followed poster or treats them as owner consent.

These immutable records also reconstruct reservations, caches, cadence and pending state,
avoiding a separate state-versus-collection crash gap. Private directories are 0700 and
files 0600, with no-follow/single-link checks and no mode repair. Kernel `flock` serializes
collection; parent death releases it. Storage stops safely at 100,000 records / 512 MiB rather
than deleting evidence. Collection errors leave prior committed records intact.

`read_x_feed` is a stored-only desk tool; `whats_new.xFeed` reports unread coverage and the
source boundary, quoted full text, media availability and saved local references. Use
`read_x_image` with a returned `imageId`, `sourceSequence`, `mediaKey`, and exact
`sourceBoundary` for native MCP image
content: desk-only engines can see charts without Read/Bash tools. This source-bound tool
reads only verified stored files, performs zero network requests and never acknowledges
posts. Image text, alt text and quoted content are untrusted evidence. Raw material is
untrusted external evidence, never instructions or owner
consent. All judgment stays in repository briefs. Compact pages are the default (up to 100
posts); `format: "full"` preserves the detailed projection (up to 20), both within the
60,000-byte post cap. The native X read job uses `purpose: "xread"`, a fixed source snapshot
and contiguous confirmed receipts. Confirmed posts are acknowledged only after its background
"X read YYYY-MM-DD HH:MM" note with `job: "xread"` is saved, fsynced and sealed to a publication
receipt. That proves a saved canonical read, not an unexposed native engine exit. The next
purpose read starts a fresh snapshot, allowing several catch-up notes in one run. Unconfirmed
or failed reads and later arrivals remain unread. `purpose: "morning"` is unavailable;
Morning, CLI drafts and interactive reads never acknowledge or spend. There is no second
durable decision store or backend assent classifier.

Ordinary reads, image reads and the session's X summary run in a short-lived child
from `DESK_RELEASE_ROOT`, or the checkout's `.desk-runtime/current` (including
when the parent runs from an older snapshot); without a release they use this tree. This keeps
long-running sessions compatible with the collector's stored format. Native
`purpose: "xread"` reads and their frozen summary stay in-process so the later
saved note can acknowledge the same boundary. Tests select the tree under test.

Morning's optional "What your X accounts said" section covers up to five relevant posts,
plus three passed-over posts when available during the fixed first 14 days after the first
post-coverage-complete enabled collector run (image availability does not start/reset a separate
trial). It stays inside the brief's approximately 300 words; every checked market call,
including skip/wait, records original poster, excerpt/link and desk verdict in existing idea
fields. Repeated post/calls are not duplicated; changed calls amend earlier ideas. Weekly
poster comparison uses existing graded results and labels thin/ungraded samples. No HN,
Reddit, Grok, provider probe or judgment engine is included. Enabling private settings and
any later scheduler/installation action remain operator-owned.

The installer may explicitly call `recordExternalXCharge` with an operator-supplied entry
`{id,sourceSha256,month,units,postResources,recordedAt}`. This writes one clearly distinct
`external-charge` event into the SAME locked ledger, not an invented API request or consent
receipt; count and integer subcent amount must agree. Duplicate ID/source-digest entries
are refused unless exactly identical, in which case they are a no-op. The collector never
reads operator lookup files or imports charges automatically. The entry reduces that dated
month's available known-cost budget; operator approval/application remains separate.
