# Agreed price watch

Delivery and recovery are described in [agreed alarm delivery](alarm-delivery.md) and
[delivered-alarm reading](alarm-read.md).

`price_watch` reads the latest conditional ideas and closing watches from the existing idea
journal. It shows explicit agreement evidence, anchored deadlines and nearest saved live-trade
distances. Reads, including `whats_new`, spend no credits; `refresh: true` requests one bounded
quote batch under the existing budget. Missing exchange trade evidence is not
upgraded into a live trade.

Agreement requires an amendment of the latest live decision with `ownerAgreement.agreedAt`,
the owner's exact `words`, and a retained Telegram message or interactive note reference plus
its SHA-256 digest. A note must corroborate the whole words and genuine decision time in a
retained inbound owner message; its creation time is not consent time. Source-free or
uncorroborated legacy notes remain proposed. A conditional entry alone is proposed. Revocation or changed economics
retires that evidence permanently; changing back or copying it cannot reactivate alerts.
Market closing watches use `action: market_watch`, exact `close_below` levels, an event deadline
and the explicit next-regular-session reporting policy. They are excluded from trade grading.

A scheduled alarm refresh prefers a paired IBKR live exchange trade. If unavailable, it may
use [Market Data real-time prices](https://www.marketdata.app/docs/api/stocks/prices/),
labelled **indicative SmartMid model midpoint** with its provider timestamp, never an
exchange trade or executable fill. It forces a current request under the existing paid
budget; a missing, future, stale or wrong-symbol clock cannot support an alarm.
The ordinary quote tools and cache-only refresh defaults retain their existing behavior.

Settled one-minute underlying trade bars cover the requested regular-session interval since
the previous successfully published poll. Their native open/high/low/close values can show
an observed price in the agreed band; a range spanning the band alone does not prove every
intervening price traded. Gaps and an uncollected right tail remain explicit. Failed research
publication cannot advance this interval cursor; genuine published, unqueued interval evidence
can still be considered later that session after completion contention. Historical touch
notifications remain dated and have a new five-minute delivery window after publication;
they do not become a current execution price.
[Stock candles](https://www.marketdata.app/docs/api/stocks/candles/) can be exchange-delayed
15 minutes even with live mode, so that tail stays unavailable until supplied. Option plans
use these bars for their **underlying condition only**.
[Option quote history](https://www.marketdata.app/docs/api/options/quotes/) is end-of-day:
no intraday option-premium touch or simultaneous spread fill is inferred.

An unconfirmed non-price entry condition no longer blocks the alarm itself: the packet and
answer reveal that it remains unconfirmed. Default execution/page condition gates stay strict.
An expired/withdrawn agreed order limit blocks alarms. Reference-leg quote repricing preserves
consent only for a single supported leg inside the unchanged explicit order limit, with the
same size, contracts, strikes, expiry, structure and other economics. Its quote observation
must advance and remain fresh, typed and within finite risk bounds. Missing explicit bounds,
model-only prices, changed terms or an out-of-limit price cannot reuse agreement. The original
retained words/time/hash, revocation, latest-head and publication verification remain intact.

The owned refresh child remains capped at 30 seconds (28 seconds for its enrichment work),
with at most 50/configured symbols; alarm broker steps have an owned eight-second bound
and refuse late cache writes. Paid reads have at most 15 seconds and a 1 MiB body,
refuse redirects and cannot save a quote/result after cancellation. Requests use the existing
provider reservation/reserve-floor rules with no paid automatic retry or new provider.

Automatic watching is **off by default**. After code review, an installation may set private
`priceWatch.enabled: true` and a verified `priceWatch.cadence` declaration (`timeZone`,
`weekdays`, `start`, `end`, `everyMinutes`, `verifiedAt`, optional `closeOffsetsMinutes`)
matching its actual newswatch schedule. Closing offsets are calendar-relative whole minutes:
up to four distinct values, -1 or 1–60. For example, [-1,1,16] can represent a near-close
point check, prompt broker-close check and later delayed-provider completion check; all
resolve against the actual full/half-day close. A timestamp alone never proves a complete
closing bar. The default remains the existing hourly intraday declaration when offsets are
absent. An installation may separately verify an active-mode 15-minute cadence; this build
installs neither cadence nor schedule.
Only that scheduled command receives the marker:

```sh
env DESK_PRICE_WATCH_SCHEDULED=1 scripts/run-job.sh newswatch
```

Preserve the installation's existing engine/environment arguments when adding the marker.
Manual runs omit it, even near a scheduled phase. `pollOccurrence(config, startedAt)` is
a cheap calendar/cadence predicate the installation can use before launching an engine;
nonmatching closing slots and holidays perform no refresh. To undo wiring, remove the marker and
disable `priceWatch.enabled`; no schedule is created by this code. Known early closes truncate
the declared phase. A claimed slot is never fetched twice, even after an uncertain failure.
Successful research publication is required before enqueueing. Enqueueing sends nothing: a
running Telegram listener has to pick the alarm up. It uses its current reply route, cap,
security and fallback, and pending owner bursts take priority.
The [delivery journal](alarm-delivery.md) allows up to three preparations per trigger,
including the first. Each can make at most one Telegram request. An abandoned preparation
can use a slot without sending anything.

The next preparation can become eligible after a recorded failure before dispatch or
a rejection the journal classifies as temporary from a Telegram error code of 429 or
500–599. The minimum waits are 30 seconds and then two minutes. A valid longer delay
from Telegram takes precedence. Expired and ineligible alerts cannot retry. An uncertain
send stays on hold. Check the delivery record before changing a bot or destination while
a retry is pending. These limits apply to this journal. The separate level watch has
its own daily phone limit. No live activation is part of a build.
