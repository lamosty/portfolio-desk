# Evaluation

Capture always runs against a fresh made-up desk in a temporary folder and cannot read your
account, broker, statements or private settings. There is no flag or environment variable that
points capture at a real desk. Both the made-up desk generator and the MCP server receive an
allow-listed environment only: `PATH`, `LANG`, `LC_ALL` and `TZ` when set, temporary `HOME`,
`TMPDIR`, `DESK_DATA_DIR` and `OML_DIR`, `DESK_DEMO=1`, `DESK_ENV_FILE=/dev/null`, and
`BUN_OPTIONS=--no-env-file`, so a `.env` in the checkout isn't read either. `ibkr.enabled` is
`false` in the made-up config. The temporary folder is removed when capture finishes, fails or is
stopped with Ctrl-C; a killed process (`kill -9`) leaves it behind, with the made-up desk in it.

The server also reads the `desk.config.json` in the checkout, so capture refuses to start while that
file differs from the commit. Keep your own values in `desk.config.json` in your data folder.

If `MARKETDATA_API_TOKEN` is set in your environment, capture passes it to the generator and the
server for public company prices and options and sets `marketdata.dailyBudget` to 200 in the
made-up config, so each case can use up to 200 credits of your real allowance; without the key, the
allowance stays 0. No other key is passed on, and capture never reads a key file. The made-up desk
has no contact for the SEC and sends it no requests, so links to earnings releases are missing. Any
reply the server cannot get is saved as unavailable. Without the key, `tax`, `options` and
`fintwit` hold little option evidence.

Capture also reads live public prices that need no key, such as crypto from Coinbase and Deribit and
index, oil and gold contracts from Hyperliquid. The evidence then holds a made-up S&P 500 beside a
real one. These requests carry nothing of yours, because the desk behind them is made up.

Capture writes `"desk": "made-up"` to each case's `capture.json`. Running on the repository's own
cases refuses evidence that lacks that field before any engine starts, because evidence captured
by an older version may hold a real account: remove that case's `evidence/` folder and capture
again. The same goes for a pack that links into `eval/`. Other pack directories aren't checked, so
read their evidence before you run them.

Freeze evidence once, then compare answers using the same brief and facts:

```sh
scripts/eval.sh capture broad
# Repeat capture for fintwit, loser, tax, options, allocation.
scripts/eval.sh run codex gpt-6.1-sol high
scripts/eval.sh run codex gpt-6-astra low
scripts/eval.sh run opencode zai/glm-5.3-flash
# Optional, consumes Claude subscription allowance:
# scripts/eval.sh run claude <model>
```

Questions, synthetic scenario context and read-only tool requests live in `eval/cases/`.
Every case receives the same fictional owner context from `eval/owner.md`; it also replaces
`ownerContext` in replayed `whats_new` outputs without changing the frozen files.
Capture calls the MCP server once per listed request against the made-up desk and freezes its
replies, including the made-up account and scoreboard replies. Capture preserves unavailable
responses and refuses to overwrite existing evidence. Remove that case's `evidence/` directory
explicitly to recapture. Evidence directories are ignored by git; only reviewed synthetic or
public-market material belongs in commits.

Each answer gets a fresh temporary working directory, no live desk/web/shell tools, no resumed
session, and the same frozen replay prompt. Subscription authentication is retained. A run removes
`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and
`ANTHROPIC_BASE_URL` from the engine's environment, so your Anthropic login never goes to another
company's gateway; other keys in your environment are passed on to the engine's program.

The programs add text of their own to a request. Codex would add your global `AGENTS.md`, so it runs
with an empty settings folder that holds only a link to your login, and the names and folder paths of
your skills, so it is told to leave them out. Claude Code adds the email address
of the account you are logged in with, which it asks Anthropic for. To leave the address out, create a
token with `claude setup-token` and set it as `CLAUDE_CODE_OAUTH_TOKEN`; the run then uses an empty
settings folder for Claude Code too. Without the token the run prints a note.

Results are private under `~/.oml-desk/eval/<timestamp>-<engine>-<model>/`:
`<case>.md`, the exact inputs/brief, traces and `run.json` with git/content hashes, CLI/bootstrap,
requested model and effort, runtime-confirmed model when available (otherwise unknown), usage, completion
and timings. A failed run exits nonzero and retains its diagnostics; it is not a completed eval.
When `DESK_DATA_DIR` is set, results and judge copies go under that directory instead.
There is no scoring code: request a blinded pairwise review. This tests judgment on equal
evidence, not live research or investment returns.
Completed runs also produce header-free judge copies under `~/.oml-desk/eval/blind/<random-id>/`.
Give the judge only these anonymous folders, randomize pair sides, and keep the mapping in
the original `run.json` private until preferences are locked.

An optional fourth argument sets Codex effort: `low`, `medium`, `high`, `xhigh`, or `default` (the
engine default when omitted). Effort variants get separate result folders; provider/model
slashes become hyphens in folder names. OpenCode reports input, output, reasoning and cached
tokens in its trace; engines' token accounting can differ.

## Forecast grades

`bun scripts/forecast-grade.ts` grades the lead's dated yes/no forecasts and the shadow models'
answers with Brier scores ((odds/100 − outcome)², lower is better, a 50% guess scores 0.250). It
reads `<dataDir>/lead/` only and writes nothing. The default output is one line; `--detail` adds
each question, scores by topic, pairs compared on shared questions, and warnings; `--weeks` gives
one row per Friday from the first run, rebuilt from resolution dates; `--today YYYY-MM-DD`
overrides today.

Each shadow run folder (`<dataDir>/lead/shadow/<date>-<name>/`) holds `brief.md` (never a
forecaster), `desk-answer.md` (the lead) and one `NAME.md` per model, each with a fenced `json`
block of question ids (`Q1`, `Q2a`) to percent odds. Two more files drive grading:

`questions.json`, one machine rule per question:

```json
{"questions": [
  {"id": "Q1", "topic": "stocks", "rule": {"kind": "any", "source": "close", "symbol": "FICX", "op": "<", "value": 62.5, "from": "2026-06-08", "to": "2026-07-10"}},
  {"id": "Q2", "topic": "stocks", "rule": {"kind": "on", "source": "close", "symbol": "FICX", "op": ">", "value": 71, "date": "2026-07-10"}},
  {"id": "Q3", "topic": "stocks", "rule": {"kind": "compare", "source": "fred", "series": "SP500", "op": ">", "date": "2026-07-10", "than": "2026-06-05"}},
  {"id": "Q4", "topic": "bitcoin", "rule": {"kind": "any", "source": "coinbase", "product": "BTC-USD", "field": "high", "op": ">", "value": 200000, "from": "2026-06-06", "to": "2026-07-10"}},
  {"id": "Q5", "topic": "fed", "resolves": "2026-07-02", "rule": {"kind": "manual"}}
]}
```

Sources: `close` (the desk's stored daily closes; `field` low, high or close), `fred` (one raw
read per series per run) and `coinbase` (daily UTC candles; `field` low, high or close). `any`
is yes on the first observation in [from, to] that meets it; `on` checks the observation on
`date`; `compare` checks `date` against `than`; `manual` waits for a mark, due on `resolves`.
A `no` waits for complete data: an observation on or after `to`, or `settleDays` (default 5)
past it with the newest observation within `gapDays` (default 4; set 7 for a weekly series) before
it, so stale data never hides a crossing. A missing exact-date observation
after settling is listed to mark.

`marks.json`, outcomes the lead sets by hand, which win over data: `{"Q5": "no", "Q6":
{"outcome": "yes", "on": "2027-03-01"}}`. `void` drops the question for everyone.

The lead's ledger, `<dataDir>/lead/predictions.md`, is scored separately and only from its
Outcome column; rows whose Odds cell is not a number point at a shadow run and are skipped. A
row whose Outcome starts with `superseded` was replaced by a newer row and is not scored.
