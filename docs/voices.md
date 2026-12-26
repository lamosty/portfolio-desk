# Watched voices

Watched voices collect new videos from selected YouTube channels. Sonnet records their checkable market claims with cited evidence, a falsifier and a date to check. The job sends an alert to the desk lead only when the speaker cites evidence the desk lacks about a holding or the AI-debt chain. The Sunday read includes a line for voices with claims logged in the last seven days.

Create `watched-voices.json` at mode 0600 in the desk data directory, normally `~/.oml-desk`. Up to 20 voices are supported. Use a channel ID from YouTube and keep each voice's slug stable. The handle, channel ID and list of tickers or theme words are optional. A missing file skips collection and analysis.

```json
{
  "voices": [
    {
      "id": "example-analyst",
      "name": "Example Analyst",
      "xHandle": "example_analyst",
      "youtubeChannelId": "UC0000000000000000000000",
      "watch": ["EXMPL", "data center debt"]
    }
  ]
}
```

YouTube collection reads only the channel feed. Each new record marks the title, link and description as metadata only. A video without a transcript stays out of analysis and claim scoring. The first successful feed supplies up to three new videos, and subsequent runs collect up to six per voice. Existing local transcripts remain readable. X is used only for handles already followed by the desk's X collector. Its existing rate is $0.005 per post read from the provider. Watched voices reuse local posts, starting with the last seven days and then continuing from the last analysed post. This job makes no X requests or additional X charges.

Run `scripts/voice-watch.sh` from the scheduler. It collects videos, checks for unread inputs, and runs Sonnet only when there is work. `read_voices` returns one item at a time, 20,000 characters per call, and the job pages through longer text with `textOffset`. The private claims file holds one current record per analysed source, including sources with no checkable claims.

## Grok X trials, sweep, usage meter and value log

- **Account store and trials:** private account trial records live in `<dataDir>/grok-x/accounts.json` (mode 600, managed through `scripts/grok-x-accounts.ts` under the `grok-x` lock; `desk.config.json` is never modified). Up to 5 accounts can be on trial at once, with at least 2 slots reserved for accounts leaning against the desk's standing view. Active trials ride the scheduled reads in their own batch with validated directional `calls`, and appear under `Trial accounts:` in the note with their side.
- X search requires `grokX.enabled` set to `true` in your private configuration. A batch
  with a recorded count of zero searches fails. A missing count means the number of
  searches is unknown. Check individual batches even if the command succeeded.
- Trial and kept accounts appear as `x-<handle lowercased>` in `read_voices` and
  `log_voice_claims`. They use the last 35 days of stored posts with identifiers like
  `x-<handle>:x:<statusId>`. The desk leaves `watched-voices.json` unchanged. Voices marked
  `trial: true` cannot trigger `voice-watch` alerts.
- After 28 days, `grok-x-accounts.ts review` checks for a `newToDesk` claim with cited
  evidence or at least five graded five-session calls with more than half correct.
  The review scores calls in memory without writing `source-direction.json`. It also
  runs before discovery and opposing reads. Dropped accounts stay out of discovery
  for 180 days.
- `grokX.maxFollowed` defaults to 30. When admitting a new account would exceed the
  limit, the review mutes eligible accounts with the fewest facts over 28 days first.
  New keeps and existing follows in `grokX.pinnedHandles` are protected during review.
  Pins count toward the limit unless the account is contrarian. Pinning never adds
  an account or reverses a mute. If no eligible account can make room, the review
  defers the decision and prints a warning. A configured canary has to be among
  the active ordinary follows. To restore a muted account use `--by owner`.

- **Contrarian accounts:** handles listed in `grokX.contrarian` are a role on the effective followed set (any entry outside it is ignored and noted in one line); they do not count toward `grokX.maxFollowed` and are never muted by the cap. They leave the normal followed batches for their own `contrarian` batch right after followed accounts, with no canary, and validated top-20 `replies` counts (`contrarian: true`, no `calls`), appear under a separate fade-signal heading in the note, stay out of followed crowd-lean counts and opinion triage (facts are handled like any other fact), and can be read back from saved run records via `readContrarianPosts`.
- **Per-holding sweep:** `morning` reads run 24-hour fact-only X searches over US equity holdings in groups of `grokX.sweepGroupSize` (default 6), sending their symbols and names. Items carry `sweep: true` and deduplicate by status link across batches and prior runs.
- **What regular reads and mover checks send:** every regular read also searches the tickers you hold, so xAI receives them each time. Mover checks (`scripts/mover-watch.ts`) send names, tickers, price moves, times and official company accounts, and can say which ones you hold. None of these fields holds a weight or an amount.
- **What discovery and the case-against read send:** the `--discover` and opposing-view prompts send xAI the desk's standing view from the private view store: its date, its risk line (up to 200 characters) and its fact line (up to 260), as the desk wrote them, which can name holdings, bets and warning signs. Discovery also sends surfaced candidate handles with their fact counts and sample post links, and the excluded handles (followed, on trial, muted or recently dropped); the case-against read sends the followed and trial handles. The standing view is free text, so it can include weights or amounts if they were written there.
- **Weekly usage meter and scale-down:** `scripts/grok-usage.ts` runs standalone without desk config or `~/.oml-desk`, serialised by `~/.local/share/grok-usage/lock` (waiting up to 3 minutes, then exiting 0 with `busy`). It starts `grok` in an empty folder inside a detached `tmux` session, reads `/usage`, always kills that exact session in `finally`, writes mode-600 `latest.json` (`{at, plan, weeklyPct, resetsAt}`), and appends to `history.jsonl` (recording `{at, error}` with no pane text on parse failures). Reads honour `latest.json` only while `resetsAt` is still ahead: `grokX.sweepStopPct` (default 70) skips the morning sweep, and `--stop-at PCT` skips the run cleanly with a skip record. `scripts/grok-x-measure.ts` reports the latest weekly % and per-day changes alongside run totals (noting that changes include other projects sharing the same Grok plan).
- **Value log:** each `grok-x` run record flags `firstFacts` (new `fact` posts touching a holding). `scripts/grok-x-value.ts mark` appends manual `changed` or `confirmed` outcomes to `<dataDir>/grok-x/value.jsonl` (mode 600), refusing any link not flagged by a saved run or already marked; `report --from --to` prints weekly runs in the desk's time zone, CLI price, tokens, latest weekly %, flagged facts, `--no-save` test runs on their own line (with cost included in the week's totals), and marked outcomes.
