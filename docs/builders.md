# Builders' read collectors

The collectors save public observations. The weekly flags are the only collected evidence read
by the AI job in `jobs/builders-read.md`; a flag is a research lead, not a trade instruction.
There are no paid requests, credentials or company mappings in the public code.

Copy `docs/builders-config.example.json` to `~/.oml-desk/builders/config.json`, set its permissions
to 600, and replace the synthetic company, board, carrier and app identifiers. Companies may
have a Greenhouse, Lever or Ashby board, an app ID, both, or neither. Company and employer
aliases, including known autonomous-vehicle employers, belong only in that private file.
Matching uses whole normalized words, plus explicit autonomous/self-driving/robotaxi names.
An unrecognized company with a name that says nothing about autonomy needs an alias update;
all its notices are still recorded. Nothing reads restricted company careers sites.

Run with Bun, `unzip` and Poppler's `pdftotext` installed:

```sh
bun scripts/builders-collect.ts
bun scripts/builders-flags.ts
```

Each script accepts an optional private data directory as its first positional argument.
The flags script also accepts a `YYYY-MM-DD` second argument for an as-of comparison.
The collector's `--force` option reparses cadence-limited sources for format recovery; successful
same-day responses are reused. A collector lock refuses overlapping writers. If a process dies,
check that it has ended before removing its stale `collect.lock`. The scripts do not schedule
jobs, write desk notes, log investment ideas or send messages.

## Storage and units

Raw responses and response metadata live under `raw/<source>/<UTC date>/` in the private data
directory. They use exclusive creation, unique filenames and mode 600. They are never overwritten
or pruned. Nested ZIP members are retained there too. Metadata includes the public URL, status,
pull time and source modification date when available. A generic User-Agent is checked by
`outboundIdentity()` at assignment. Requests use the shared machine-wide host gate, at least 10 seconds apart per host, with
a 120-second timeout covering the response body. Failures append a failure row and do not stop
other sources. No personal contact address is sent.

`counts.jsonl` is append-only and mode 600. Every observation carries `date`, `source`, `entity`,
`metric`, `value`, `rawPath` and `collectedAt`. The observation date is the snapshot day for jobs
and app ranks, notice date for WARN, publication date for posts and first day of the measured
month for trips and crashes. Repeated snapshots and recovered parsing stay in the log. Use the
latest successful complete WARN snapshot, rather than summing the history of snapshots.

| Metric | Value and additional evidence |
| --- | --- |
| `openings` | Open job IDs in a department; jobs with multiple departments count in each. |
| `openings_total` | Distinct listed job IDs across a board. Greenhouse needs `content=true` to expose departments. |
| `notice` | Employees affected, with employer, effective date and notice identity. All source rows are kept, including published duplicate rows. A PDF notice without headcount has an explicit missing-count detail and a zero placeholder. |
| `trips` | Carrier's published monthly trips, with mode `driverless`, `drivered` or `unsplit`. |
| `reports` | Distinct NHTSA report IDs by incident month, keeping the latest report version across current and archived files. All input raw paths and the current file date accompany the count. |
| `post` | One first sighting, with title, date, URL and feed identity. |
| `rank` | Position in the published free chart; zero explicitly means outside the returned chart, not a made-up numeric rank. |
| `pull_complete` | Successful source snapshot. |
| `failure` | Failed request or parsing attempt; retained after recovery. |

## Baselines and cadence

Jobs and the blog are pulled on every collection run. App ranking collection is off as of
2026-10-22: the one robots check at `rss.applemarketingtools.com` redirected to
`rss.marketingtools.apple.com`, and an equivalent US travel-app top-free chart was
not verified. The old Apple chart URL is ignored; the collector declares this in
`gaps` and preserves saved ranks without adding new ones. California WARN is downloaded
weekly, as permitted by the source inventory. Texas and CPUC also default to weekly, and NHTSA
can be checked weekly for its monthly release. Cadence is private configuration. Historical
PDFs and ZIPs reuse saved responses; the newest CPUC ZIP is checked again on its next due run.
The first run backfills published WARN files and deployment summaries and both current and
archived NHTSA files. Source duplicate notices are retained, but a notice identity is flagged
only once per read window. A source must complete its initial WARN snapshot before new notices
can be distinguished from history. Recovery does not turn historical notices into new flags.

For jobs and charts, weekly samples are at least seven days apart, counting backward from the
latest snapshot. Four previous samples supply the median; while fewer exist, the first snapshot
is the baseline and a qualifying flag says "short baseline". Missing/failed boards do not become
zero departments. A successfully returned board explicitly records a disappeared department as
zero. Unranked apps are coverage gaps and do not create invented ten-place moves.

Job flags require both a 20% change and five openings; chart flags require ten places. Trip
flags require a 15% change from the preceding calendar month. Only driverless trips decide a
split-mode flag. Older unsplit observations stay separate, so there is no comparison across the
split boundary; drivered observations remain in the parsed history. Crash flags require both
30% and three reports against the previous three calendar months' mean. The newest eligible
incident month must reach its operator's measured median lag to 90% completeness, and the
operator must average at least 20 reports per month in the mature reference window. Each crash
flag states its cutoff and whether it is provisional. These counts are activity evidence, not
exposure-adjusted safety rates.

The first WARN/blog pull establishes the seen baseline. The first flags file separately lists
items dated in the preceding 30 days as `recentContext`, labelled "before baseline". They are
not flags. Later files compare first sightings against the preceding flags file's generation
time. Monthly numeric flags always show the latest eligible comparison, even if unchanged
since last week's read. Every flag includes both numbers, evidence dates and raw paths.
`flags/<date>.json` is atomically replaced when rerun for the same date; raw pulls and counts are
never replaced. Coverage, unresolved failures and the number of recovered failures accompany
flags, so an empty flags list cannot silently stand in for missing collection.

## NHTSA maturity calibration

### Timely flag setting

The flag setting uses **the median lag to 90% of the latest-known monthly count, measured
separately for each operator**. An operator can flag only when its reference average is at
least 20 reports per calendar month. Every other operator remains context only, including an
operator without enough mature data to estimate its lag. There is no fallback that assumes
an unmeasured operator is mature.

Use the reconstructed submission vintages described below. For each nonzero cohort, find
the first release-month lag at which its count reaches 90% of the reference count, then take
that operator's median across cohorts. A half-month median is rounded upward to the next
whole release month. Reference cohorts end 16 months before the file month, allowing the
strict lag to develop. For the volume floor, divide all reference reports by every calendar
month from the operator's first recorded incident through that common reference end,
including zero-report months. Do not average only the nonzero months. The collector
recomputes these statistics from current/archive report versions and saves the measured
profile with its monthly counts; the flags run reads that profile rather than embedding a
company map in public code.

A month that has reached its operator's 90% lag but not the strict 16-month lag is explicitly
**provisional**, both on any flag and in the per-operator context in the flags file. Passing
the median lag means typical completeness, not a guarantee about this particular month.
Small operators' context cannot turn into threshold flags. The fixed 30% change threshold
still applies; reaching maturity alone does not produce a flag.

### Strict 5% benchmark

The retained strict rule is **16 calendar months from the incident month to the file month**.
A recent crash-report collapse must not become a flag just because the available rows
contain almost no reports yet. This lag makes the strict series historical context, rather
than a timely measure of current deployment.

Month labels stay calendar labels. Parsing a month at local midnight and converting it to
UTC can move it to the preceding month. The corrected parser replaces the previous NHTSA
snapshot when building flags; existing count rows and raw pulls remain untouched in the
append-only log.

Calibration uses the [current ADS CSV](https://static.nhtsa.gov/odi/ffdd/sgo-2021-01/SGO-2021-01_Incident_Reports_ADS.csv)
and [ADS archive](https://static.nhtsa.gov/odi/ffdd/sgo-2021-01/Archive-2021-2025/SGO-2021-01_Incident_Reports_ADS.csv).
These are reporting populations, **not independent historical monthly snapshots**. A file's
modification date must not be mistaken for every row's reporting date.

Reconstruct earlier monthly counts from retained report versions and `Report Submission
Date`. At each reconstructed date, retain the latest version already submitted and count
its report ID in its then-recorded operator and incident month. A submission in one month
is included from the following month's release. This conservatively uses only whole
submission months; it does not claim to recover a release's exact intra-month contents.
The reference is each cohort's latest-known count, not a promise that no further revision
can occur. Saved raw files must continue accumulating for validation against actual future
releases.

For the strict calibration, “large reporters” means operators with at least 100 distinct
report IDs in the combined files. Include all their nonzero operator-month cohorts with
enough history for the strict lag; exclude recent censored cohorts without silently dropping
small monthly cohorts. For each cohort, error is the absolute difference between the
reconstructed and latest-known count divided by the latest-known count. A lag passes only
if **every** included cohort is within 5%. Installation measurements and sample sizes come
from its retained evidence. The strict cutoff and reconstructed-evidence basis remain in
every flags file beside the per-operator timely setting, even when no NHTSA flag is raised.

## WARN calendar-date repair

Date-only values are parsed as calendar dates in the shared helper, including US month/day/year
and ISO dates. They never pass through local midnight. Explicitly zoned RSS and HTTP clocks
retain their timestamp handling.

A repair appends replacement records to the existing log after checking affected PDF notice
observations against their saved publications. Each correction names its original one-based
log row with `replacesRow`. The original bytes, row slots, duplicate observations, collection
times, employers, amounts, locations and raw paths are preserved. Only the notice/effective
calendar dates and their corresponding identity parts change. New parser results carry
`calendarDates: true`, so the migration is idempotent.

`readCounts()` applies these replacements before the collector or flags sees the history;
it does not count a correction as a new observation. Readers must use this effective view,
rather than treating append-only correction records as new notices. Raw files are untouched.
