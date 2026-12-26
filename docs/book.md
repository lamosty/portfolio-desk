# Standing stores and the archived Book

The legacy Markdown Book (`<dataDir>/book/`) is retired; installations that ran the archive migration keep it as a read-only tree at
`<dataDir>/archive/book-2026-12/`. Runtime tools, watchers, the Sunday Angles run, and the web site
no longer read or write Book Markdown chapters.

## Active replacements

The Book's responsibilities now live in three structured stores under `<dataDir>/`:

1. **`agreements.json`** — owner-agreed rules, pots, bet ceilings, position labels, price alarms
   (`levels`), event watches (`events`), waiting plan steps (`plan`), stress watches (`stress`),
   fund currency mappings (`fundMap`) and standing-plan overrides.
   - Single write route: `bun scripts/agreements-write.ts <read|recover|check-gate|apply> [--root <dir>]`.
   - Enforces compare-and-swap revisions, an OS lock (`agreements.lock`), a 24 KB byte ceiling, an
     append-only audit history (`agreements-history.jsonl`), and explicit owner assent (`ownerWords`
     and `source`) for any change to an owner-tagged record.
   - Fail-closed: if `agreements.json` is missing, corrupt, or blocked by a leftover transition
     journal, watchers and tools report the error and never fall back to Book Markdown.

2. **`desk-view.json`** — the desk's standing market view, per-holding stances and business tests,
   warning signs (`signs`), outside-calendar dates and linked results companies (`outside`), and
   the latest weekly scorecard summary (`result`).
   - Single write route: `bun scripts/desk-view-write.ts <show|check|init|migrate|set-view|set-holding|remove-holding|sign-set|sign-off|outside-add|outside-remove|set-result> [--root <dir>]`.
   - Uses `desk-view.lock` and atomic `0600` temp-file renames.
   - One-time Book import: `bun scripts/desk-view-write.ts migrate --from-book <bookDir>` extracts
     the desk view, holdings, warning signs and outside-calendar rows from an existing Book with a
     coverage gate that refuses if any Book record is missing from the result, and seeds
     `weekly/latest.md`.

3. **`weekly/latest.md`** (and dated snapshots `weekly/YYYY-MM-DD.md`) — the Sunday Angles weekly
   page. `whats_new` returns the full weekly page text alongside the compact `stateProjection`
   built from `agreements.json`, `desk-view.json`, and saved account state.

## Who writes

Analyst sessions read the weekly page before every answer and the desk's current state beside it.
The archived Book is history only; a session reads a chapter there only to see what was said before.

- When the owner decides something, an interactive session records it in `agreements.json` with
  `bun scripts/agreements-write.ts apply`, quoting the owner's words: rules, labels, pots, waiting
  plan steps, price alarms, event watches and stress watches.
- When the desk's view changes, an interactive session records it in `desk-view.json` with
  `bun scripts/desk-view-write.ts`: the standing view, each holding's stance and business test,
  warning signs and outside dates. `set-holding` takes `--test-date YYYY-MM-DD` and
  `--test-date-status confirmed|estimated`; a date without a mark reads as estimated, and a new
  date drops the old mark. An outside date carries its source link and the day it was read.
- Each change carries the date and one line on why.
- Background jobs write neither store and propose changes in their note. The one exception is the
  Angles run, whose code installs the weekly page and, from the judge's final note, may turn a
  warning sign on and add outside-calendar records, never the reverse.

## Routing settings

A hand-over changes only `lead` (or `buildLead`) in the private `desk.config.json`; agent prompts
get the address from `bun scripts/lead.ts` (`--build` for the build lead, `--json` for host, engine
and id). Both default to unset and accept full Coplora conversation links or a chat link
(`<board>/chat/<number>`) for `lead`, `buildLead` and `watchTriage`. A chat link keeps working when
the chat moves to a new session; `--json` then prints `{"chat": N}`, and Coplora's `send`, `read`
and `topic` take `chat` in place of host, engine and id. An optional
`watchTriage` link takes information-only watch notices (breadth early notes, macro, VIX curve,
forced flow, non-holding results, event watches, job problems, stress, key recovery, exposed
wallets, non-trigger old-coin lines, and the mistake exam). Agreed level alarms, agreed old-coin triggers, holding and manual results notices,
and Telegram replies use the lead. A missing or invalid triage link falls back to the lead.

For board delivery, the level and event watches also expect a local helper at
`$DESK_DATA_DIR/bin/level-notify.ts`. This export does not install it. A lead link alone
cannot deliver those board messages. A missing helper can leave a handoff uncertain.
Check the alert's saved result before assuming anyone received it.

With no lead configured, the level and event watches can use Telegram directly.
An event can take this route even if you set a triage link. Macro, forced-flow and
VIX-curve watches can use Telegram when they have no board destination. Before enabling
these routes, [configure your own private Telegram chat](telegram.md) and check the
destination. The voices and first-mover watches require a board.

**Phone privacy.** A price level marked `phone: false` needs a board lead and its
local helper for delivery. Without a lead, the watch blocks that alert from
Telegram, including when it handles the alert as an event. This setting applies
to a price level. Ordinary event watches can still use Telegram.
An earlier failed or uncertain attempt can use up the daily phone slot. A successful
job exit does not confirm delivery.

## Archiving and restoring the Book

At landing, move the entire legacy Book tree read-only into the archive without dropping files:

```sh
bun scripts/archive-book.ts
```

To reverse the archive move and restore write permissions:

```sh
bun scripts/restore-book.ts
```

Both scripts work in the desk data folder from config (`DESK_DATA_DIR` when set, so a run on a
copy never touches the live Book), refuse any path outside its `book` folder and the direct
children of its `archive` folder, and refuse symlinks.

## Watchers and checks

- **Price-level alarms** (`bun scripts/level-watch.ts`, `ops/systemd/desk-level-watch.{service,timer}`):
  reads `levels` and waiting `plan` steps from `agreements.json`. Retains `level-watch-state.json`
  and `level-watch-status.json`, and checks the 1% rearm margin, the 2% extended-hours buffer,
  closing prices and the recorded sale instructions. The daily limit applies to the dedicated
  phone channel for each level and day. Even a failed or uncertain attempt can use
  that slot, so a later closing verdict may have no phone notice. Check the saved
  channel results and the phone privacy guidance above before enabling the watch.
- **Stress watch** (`bun scripts/stress-watch.ts`): reads `stress` entries from `agreements.json`,
  plus automatic bitcoin/index volatility and VIX-inversion triggers. Quiet-logged bounces write to
  `watch-quiet/<UTC day>.jsonl`.
- **Event watch** (`bun scripts/event-watch.ts`): reads `sec_registration` events from
  `agreements.json`. With a valid lead it asks the local helper to notify the selected
  board conversation. Without a lead, an ordinary event can go to Telegram even when
  you set a triage link. Check the recorded delivery outcome after a failure.
- **Play-money watch** (`src/play-money-watch.ts`): computes play-pot usage from `labels` and
  `pots` in `agreements.json` against the latest saved account reading or end-of-day statement.
- **Results release watch** (`bun scripts/results-watch.ts`) and **daily results-date refresh**
  (`bun scripts/refresh-results-dates.ts`): combine saved holdings, open `plan` steps in
  `agreements.json`, open ideas, and `outside` `results` lists in `desk-view.json`.
- **Warning signs and outside calendar**: `whats_new`, `log_idea`, and `bet_card` read `signs` and
  `outside` directly from `desk-view.json`. The Sunday Angles run installs `weekly/latest.md` and
  may only turn signs on and add new outside-calendar ids in `desk-view.json`; turning signs off
  or editing/removing outside rows stays with the lead via `scripts/desk-view-write.ts`.
- **Check pairs on ideas and waiting steps**: `log_idea` enforces check/review note pairs on desk
  buys, adds, and pre-results sales (with live owner agreements, owner picks, wild tickets and
  option buy-to-close exits exempt). Editing `agreements.json` never rewrites `ideas.jsonl`;
  reconcile settled decisions with an explicit `log_idea` amendment.

## First agreement on a new desk

`apply` accepts `expectedRevision: 0` when no agreements file exists. It creates revision 1
under the same lock, schema checks and owner-assent requirements as later writes. Start `next`
from `emptyAgreementsStore()` exported by `src/agreements.ts`, then add the agreed record;
do not use `init` or a demo to bootstrap a real desk. Later applies use the revision from `read`.
An existing corrupt store or unfinished recovery still fails; it is never replaced with an empty store.

## First desk view

`init` needs a complete JSON document. Save this synthetic starting point as `desk-view.json`
outside the checkout, replace the text with your own view, then initialise and check it:

```json
{
  "version": 1,
  "updatedAt": "2026-12-20T12:00:00.000Z",
  "view": {"asOf": "2026-12-20", "risk": "Not assessed yet", "fact": "No research recorded yet", "nextEuro": "Await the owner's decision"},
  "holdings": [], "signs": [], "outside": []
}
```

```sh
bun scripts/desk-view-write.ts init --json /path/to/desk-view.json
bun scripts/desk-view-write.ts check
```
