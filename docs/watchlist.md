# Saved Favorites collection and scan

The current desk reads `owner-watchlist.json` only from its private data directory
(`DESK_DATA_DIR`, normally `~/.oml-desk`). Membership is not checked into this repository.
It does not read the old project's watchlist, infer the list from a note's symbol header,
or contact Client Portal. A missing private file leaves default collection unchanged and
makes an explicit watchlist scan report `source_missing`; invalid membership fails visibly.

The version 1 schema lives in `src/data/watchlist.ts`. It retains the source note filename,
source date, SHA-256 of that transcription and source omissions, plus each entry's original
symbol, identity, venue, currency and routing reason. `supported` requires a US USD stock or
fund with an explicit collector symbol. Other entries must omit that symbol. They distinguish
an unresolved identity from a venue or asset class this particular route does not support.
This is a limitation of this route, not a claim that foreign instruments cannot be collected.

Same-spelling US histories never substitute for an unrouted listing on another exchange.
A supported US entry whose stored history has foreign currency
or calendar evidence reports `identity_conflict` and is excluded from watchlist collection.
Berkshire class B may use the desk's existing `BRK-B` spelling when the source explicitly says
`BRK B`. No aliases are inferred for European products, coins, FX or futures.

Default collection appends routed Favorites to its existing deduplicated membership. It does
not add a theme, affect theme breadth or alter the default scan universe. This preview is a
fictional example; replace the symbols and quoted placeholders with reviewed installation values:

```sh
DESK_IBKR_CLIENT_ID='<dedicated-unused-client>' bash scripts/collect-bars.sh --watchlist --symbols AAA,BBB --through '<settled-date>' --dry-run
```

After reviewing membership and the preview, remove `--dry-run` for that bounded backfill.
The fixed date must be settled; existing per-name gaps, overlap checks, source provenance,
serial broker pacing and paid fallback budget still apply. No account subscription is made
for this scope. Omit `--symbols` to select all routed Favorites. A direct call to
`collectBars({watchlist:true,...})` has the same scope. The dedicated client must not collide
with other broker work. Avoid another scheduled capture's lane; this adds no schedule.

Scoped status is `logs/collect-bars-watchlist-status.json` and its wrapper log is
`logs/collect-bars-watchlist.log`. It shares the existing collector lock. It never replaces
`collect-bars-status.json` or `collect-bars.log`, the whole-universe evidence. Preview logging
retains the existing separate preview log. Raw responses and canonical per-symbol daily bars
use the current collector's existing directories. This does not activate alarms or orders.

Call `scan({preset:"momentum",universe:"watchlist",detail:true})` in a fresh desk MCP process. The result's
`watchlist.entries` contains **every** saved entry regardless of hit limits or the scan's
61-close requirement. It names missing, stale and insufficient histories separately from
identity and route problems. Internal missing sessions and incomplete observations stay
visible. Standard ranked `rows` retain the existing preset calculation and limits; their
coverage counts cover eligible routed symbols, while `watchlist.entries` covers the full list.
Without `detail:true`, MCP returns compact coverage counts and a detail pointer, omitting
individual entries; every saved member is still considered.

MCP registers the enum when `src/server.ts` starts. Writing private membership is visible on
the next watchlist call in a process running this code; changing source code does not reload
an existing server. An already-running lead tool catalog will not silently gain the enum.
Its managed desk connector must be reconnected/restarted through the installation's allowed
route, after review. Until then a bounded local import of `scan` with `withCachedData` can
produce read-only proof; it is not evidence that the existing connector has refreshed.

Focused verification:

```sh
bun run test test/watchlist.test.ts test/collect-bars-job.test.ts test/own-bars.test.ts
bun run typecheck
```

The private activation manifest should be reconciled against every category of the saved
transcription, rather than stale legacy extras. Retain screenshot truncation and unshared
lists as omissions. The manifest's source hash identifies a transcription, not independently
verified screenshot pixels. Install it owner-readable only after reviewing that concrete file.
