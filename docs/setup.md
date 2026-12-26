# Portfolio Desk setup

AI portfolio management you run yourself. The agents research and size every idea; you decide every trade.

How to install the desk by hand, connect its data sources and register it with an MCP client.
Most people let their agent do this: the [README](../README.md#set-it-up-with-your-agent) has
the prompt, and [the agent's guide](agent-setup.md) is what the agent follows.

## Try the demo

The demo makes up a whole desk in a new temporary folder and serves it on a local web page.
Once the packages are installed it uses no keys, no broker and no network.

```sh
git clone https://github.com/lamosty/portfolio-desk.git portfolio-desk && cd portfolio-desk && bun install
DESK_DEMO=1 DESK_WEB_PORT=4747 bun run src/web/server.ts
```

Open <http://127.0.0.1:4747> and stop it with Ctrl+C. The demo always shows one evening, after
the close of the last full US trading day from Monday to Thursday, and its clock stands still there,
so every page tells the same story whenever you start it. Each run leaves its generated folder (about 8 MB) in the system
temp directory, including on macOS. The demo shows the dashboard;
working with the agent needs the setup below.

## Step by step

You need Git, [Bun](https://bun.sh/) 1.3.9 or later (tested with 1.4.2 on Linux and 1.3.9 on
macOS), Bash, `timeout` and `flock`, and a signed-in Claude Code or Codex CLI. On macOS,
`brew install coreutils flock` supplies the last two. Prices can come from a read-only IBKR TWS/Gateway
API connection or a MarketData.app key. No previous installation is needed. The test suite also
needs [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`).

The desk is developed and run on Linux, and has also been tested on macOS 26 on Apple Silicon.
On macOS, keep the data directory on a real path such as `~/.oml-desk`: `/tmp` and `/var` are
links there, and the stores refuse them. A few feeds run only on Linux;
[macOS with launchd](jobs.md#macos-with-launchd) lists them. Native Windows isn't supported;
WSL2 works.

1. Clone the repository and install dependencies. These examples use `portfolio-desk` as
   the local directory name. Keep the default data directory `~/.oml-desk` unless you have a
   reason not to: the checkout's `.mcp.json` already points Claude Code at it.

   ```sh
   git clone https://github.com/lamosty/portfolio-desk.git portfolio-desk
   cd portfolio-desk
   bun install
   export DESK_DATA_DIR="$HOME/.oml-desk"
   umask 077
   mkdir -p -m 700 "$DESK_DATA_DIR"
   chmod 700 "$DESK_DATA_DIR"
   ```

2. Create credential files with mode `0600` (for an existing chosen file, run
   `chmod 600 "${DESK_ENV_FILE:-$DESK_DATA_DIR/.env}"`). Keep the desk directory mode `0700`.

   Put credentials in the private `$DESK_DATA_DIR/.env`, or select an existing env file with
   `DESK_ENV_FILE`. Do not commit it. Supported credential/connection names are
   `MARKETDATA_API_TOKEN`, `IBKR_TWS_HOST`, `IBKR_TWS_PORT`, `FLEX_TOKEN`, `FLEX_QUERY_ID`,
   `FLEX_TRADES_QUERY_ID`, `FRED_API_KEY`, `SEC_USER_AGENT` and optional `X_BEARER_TOKEN`. FRED and SEC enable official
   macro/filing research; Flex enables statement fallback and trading history. Configure
   TWS/Gateway's socket API and read-only access if using it.

   Create a private `$DESK_DATA_DIR/desk.config.json`:

   ```json
   {"benchmark":"SPY","marketdata":{"dailyBudget":100},"archiveDir":"archive","sec":{"contact":"desk@example.org"}}
   ```

   Without a broker, add `"ibkr":{"enabled":false}` so the desk never tries the default gateway
   at `127.0.0.1:4001`.

   **For SEC filings, set the SEC contact.** Put a name and an address on a domain you own in
   `SEC_USER_AGENT` (for example `SEC_USER_AGENT=Jane Doe desk@example.org`, with your own
   address), and the same address in `sec.contact`. Some SEC reads send only `sec.contact`, and
   only when it matches the address in `SEC_USER_AGENT`. The desk refuses common personal
   addresses such as Gmail or iCloud there, and example addresses such as `example.org` count as
   no contact. Until both settings are in, the desk sends no SEC request, says which setting is
   missing, and everything that doesn't need filings works. A request the SEC refuses pauses
   every SEC read on the machine for 24 hours.

   SPY is an illustrative comparator. The allowance limits paid data, not trading; choose your
   own. Public defaults allow zero paid credits, even with a valid key. It is not the whole
   spend: with a MarketData key, whenever IBKR is off or refuses the connection, the price
   collector may also refill history with up to 2,000 credits a day. To cap that refill at N
   credits a day, set `marketdata.reserveFloor` to your plan's daily credits minus
   `dailyBudget` minus N; N = 0 turns it off. Set it before the first run with a key;
   [Configuration and data sources](#configuration-and-data-sources) has the details.
   The optional research archive stays in this data directory rather than reading a
   pre-existing archive elsewhere on the machine.
   Optional `timeZone` sets the desk’s IANA time zone (for example, `America/New_York`);
   otherwise the machine’s own time zone is used for local dates and clocks.
   Optional `wealth.comparators: {currency, primary: {symbol, currency}, nasdaq: {symbol, currency}, secondary: {symbol, currency}}` sets the reporting currency and each comparator’s native currency. Public defaults are USD reporting with SPY, QQQ and SPY, each native USD; different currencies require dated FX.
   Optional `drivers.nonDollarTwins` lists non-dollar symbols excluded from dollar-driver grading; it defaults to an empty list.
   Optional `drivers.instrumentFactors: { [symbol]: {market, tilt, bitcoin} }` assigns exact sensitivities to additional instruments; it defaults to an empty object. Use uppercase symbols.
   Optional `hyperliquid.proxies: { [symbol]: perp }` adds perpetual-contract proxies (for example, `{"ZZZA":"SP500"}`); it defaults to an empty object. Use uppercase symbols and contract names.
   Optional `drivers.deal: {from, baseline, through}` uses `YYYY-MM-DD` dates, with `baseline` the preceding close; omit it to hide the deal comparison.
   The weekly bitcoin band rule needs your own steps in `btcBandRule.sales` and `btcBandRule.buybacks`; [its guide](btc-band-rule.md) has an example. Optional `btcBandRule.startsOn` sets a new ledger’s `YYYY-MM-DD` start; otherwise it uses the first run’s latest completed UTC Sunday, matching the active fit. Existing ledgers keep their start.
   Optional `oldCoin.ruleLine` adds the installation’s own reminder as one sentence to the old-coin phone alarm; without it the alarm carries none.
   Optional `tradesVsNothing.proxies` lists `{symbol,currency,kind,substitute,label}` routes; `kind: "listing"` also needs `substituteCurrency`, while `"bitcoin"` scales to the product’s prior year-end mark.
   Optional `tradesVsNothing.pencePrefixedGbp` lists symbols whose older IBKR GBP rows contain pence; both route lists default to empty.
   Add `owner.md` there with your currency, accounts, residency, purpose and preferences;
   without it the agent asks for context and continues generically.

3. Build public theme memberships, then collect a bounded first price batch:

   A partial theme refresh can reflect deliberately disabled issuers. Check `refreshErrors`
   and `unsupportedThemes` before interpreting missing memberships as a provider outage.
   Yahoo is off by default. A recent gap left by IBKR can still use the paid fallback
   when a key and sufficient credits are present.

   ```sh
   bun run themes:refresh
   scripts/collect-bars.sh --dry-run --symbols SPY,PEP --limit 2
   scripts/collect-bars.sh --symbols SPY,PEP --limit 2
   scripts/collect-bars.sh --dry-run --limit 38
   scripts/collect-bars.sh --limit 38
   ```

   `themes:refresh` takes about two minutes and prints nothing until it ends. A provider may
   ask it to pause; rerun after the printed pause, or build the themes whose sources answer
   with `bun scripts/build-themes.ts --allow-unavailable`. Without a broker or a key, the price
   collection stops with "No price source is configured".

   These batches cover at most 40 symbols. The benchmark goes first; PEP is included because
   the current full smoke test uses it for options and needs its local prices. Memberships are
   not prices: breadth stays partial until further batches finish. Run again to resume.
   Collect after the US session has settled; configure timing in your installation.
   A broker historical-farm error such as 2105 falls back to MarketData when its key and allowance
   are available. A fresh one-year fallback normally costs one credit per symbol.

   For IBKR statements, configure XML portfolio/activity Flex Web Service queries, then run:

   ```sh
   bun scripts/fetch-flex.ts all
   ```

   Include Cash Transactions and Change in NAV for cash-flow-aware history. Missing
   sections or still-generating reports are reported explicitly; see [Flex statements](data.md#ibkr-flex-statements).

4. Register the desk with your client.

   - **Claude Code, default data directory:** nothing to add. The checkout's `.mcp.json`
     registers `desk`. The first time you start `claude` in the checkout, it asks you to approve
     it. Don't also run `claude mcp add desk`: that registers it twice.
   - **Claude Code, another data directory:** register a local entry with absolute paths:

     ```sh
     claude mcp add desk --transport stdio \
       --env DESK_DATA_DIR="$DESK_DATA_DIR" \
       -- bun run --silent "$PWD/src/server.ts"
     ```

     Claude Code then warns that `desk` is defined in two scopes; `claude mcp get desk` shows
     that your local entry is the one in use. Don't remove the project entry as the warning
     suggests: that edits the tracked `.mcp.json`.
   - **Codex:** registration is global:

     ```sh
     codex mcp add desk \
       --env DESK_DATA_DIR="$DESK_DATA_DIR" \
       -- bun run --silent "$PWD/src/server.ts"
     ```

     Set `tool_timeout_sec = 1800` under `[mcp_servers.desk]` in its private config for cold
     SEC discovery. For unattended `codex exec`, also set
     `default_tools_approval_mode = "approve"` there so desk calls can run. See
     [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

   With a custom credential file, add `--env DESK_ENV_FILE=<path>` (it selects only a path).
   Each session picks its own broker client ID. To fix one, add
   `--env DESK_IBKR_CLIENT_ID=<number>`; concurrent sessions need different numbers. The
   source folder defaults to `sources` inside the data directory, so `OML_DIR` is needed only
   to move it.

5. Start a fresh client in this checkout. In Claude Code, ask `/morning`; in Codex, ask
   “Give me my morning market-money plan, following `.claude/commands/morning.md`.”
   The first call is `whats_new`; incomplete account/history coverage stays explicit.

**Check the tools.** `scripts/smoke.sh` calls every tool but eight once, against a copy of your
data directory; it refuses the live one. It takes about a minute and reads the SEC through
`insiders`, which fails until both SEC settings are in.

```sh
cp -a "$HOME/.oml-desk" "$HOME/desk-smoke-copy"
DESK_DATA_DIR="$HOME/desk-smoke-copy" DESK_IBKR_CLIENT_ID=91 scripts/smoke.sh
rm -rf "$HOME/desk-smoke-copy"
```

- It skips eight tools: `result_part`, `read_x_image`, `read_reddit`, `log_voice_claims`,
  `confirm_earnings`, `log_post`, `bet_card` and `wild_list`.
- It writes into the copy: a smoke idea, a smoke note and whatever caches the tools fill.
- It can spend MarketData credits within your allowance; the summary line prints how many.
- OK means the tool answered; the gaps after it list what was missing. It hides each tool's
  output, so call a failing tool in a desk session to see its error.
- On a correct install without a broker or a key, expect `account`, `option_chain` and
  `options_calc` to fail and the exit code to be 1. `options_calc` prices a selected contract
  only from saved IBKR contract details, even with a MarketData key. `insiders` fails without
  an SEC contact or while SEC reads are paused. Any other failure is worth a look.

**A first job.** `scripts/run-job.sh healthcheck` runs a short check with Claude;
`DESK_JOB_ENGINE=codex scripts/run-job.sh healthcheck` uses Codex. It uses your AI subscription.
Without a broker its verdict is `FAIL No account data`, while the run is recorded with outcome
`ok` in `logs/runs.jsonl`: the FAIL only says there is no account to read yet. If it prints
nothing and exits with code 127, the runner did not find `claude` or `codex`; the newest
`job-healthcheck-*.log` in `$DESK_DATA_DIR/logs` holds the reason.

**The dashboard on your own data.** `bun run src/web/server.ts` serves it at
<http://127.0.0.1:3000>, on your own machine only. Opening it after the US close can spend
MarketData credits; [paid site prices](#paid-site-prices) says how many.

**Schedules.** Point any scheduler at `scripts/run-job.sh <job>`.
[Scheduling jobs](jobs.md#scheduling-jobs) has systemd, crontab and launchd examples. Nothing in
this repository installs a schedule. Agent jobs and their timing are under
[Background jobs](jobs.md#background-jobs).

## Configuration and data sources

A clean checkout starts the MCP server without credentials or source files. `whats_new`
reports missing owner context, account data, benchmark bars and theme membership with setup
instructions. No private account data or usable market-history dataset is bundled; NOTICE identifies
the small recorded SEC and Bitcoin public-data test fixtures.

Public `desk.config.json` has generic defaults: no benchmark, no sizing preferences, and no
paid-data allowance. `dataDir: ""` uses `$HOME/.oml-desk`; `DESK_DATA_DIR` selects another
location. Source and theme paths are relative to that directory unless absolute.

One optional private `desk.config.json` in the data directory overrides public defaults;
`ibkr`, `marketdata`, `budgets`, `wealth`, `drivers` and `hyperliquid` merge by field. A comparator block replaces the full set of comparator definitions. It never redirects the data directory.
`DESK_DATA_DIR`, `OML_DIR` and `DESK_IBKR_CLIENT_ID` retain precedence. Configure your source
paths, comparator, option model risk-free rate, provider credit allowance and any confirmed
sizing preferences there. The public zero model rate is an unset assumption, not a market observation.

Five sources start off. Check the [source-specific terms](../README.md#sources-and-their-terms)
before enabling any of them in your private `desk.config.json`. Only use a provider if your
own agreement permits the planned access and use.

- `ownTermsSources` is a list of strings. Omit it or use `[]` to leave all three readers off.
  Choose `"yahoo"` for Yahoo Finance prices, `"global-x"` for Global X holdings or
  `"project-eleven"` for Project Eleven's address list. For example, `"ownTermsSources": ["yahoo"]`
  opts into Yahoo alone. An unknown value prevents the configuration from loading.
- `grokX.enabled` must be `true` for X searches. Those searches use your Grok subscription.
- DTCC requires a nonempty `creditSwaps.names` list of issuers with a key, name and match pattern.

Restart running readers after a settings change. An off source can leave gaps in quotes,
warnings, history and theme coverage. Previously saved files stay on disk.

On an existing installation, review earlier observations and outstanding alerts before
switching sources. With Yahoo off, the stress watch can still report a price outage.
The level watch and its displays can then use only saved prices marked as coming
from MarketData. When credits are low and the watch would reuse a saved Yahoo
price or one with no recorded source, it reports missing coverage for that symbol.
It makes no replacement request and triggers no alert from the skipped price.

Turning off Project Eleven stops new list requests. The address watch can keep checking a previously saved list with other
providers until it successfully refreshes the list. Check the list date as well as
the latest sweep time.

[Daily bitcoin fund estimates](btc-fund-flows.md) use your own file of issuer figures.

`marketdata.maxQuoteSymbols` caps symbols per quote call (default 10; excess symbols are
truncated). `marketdata.reserveFloor` keeps that many provider credits unspent (default 0
credits). `ibkr.timeoutMs` bounds broker connection and read operations in milliseconds
(default 12000, or 12 seconds). Set `ibkr.enabled` (default true) to false when no gateway
runs: account and price-history connections then refuse with "broker is turned off in the
configuration", the site reads no broker prices, and price collection uses its other source
as if no gateway ran. Paper orders keep their own switch, `orders.enabled`, and their own
endpoint. Set these beside `marketdata.dailyBudget` in the private
config; these defaults are operational settings, not confirmed owner preferences.

`keyNews` adds your own headline feed and search feed to the key-news watch, each with a
`name` and an https `url`; without it the watch reads only Bitcoin Core's feed. The shape and
its options are in [news sources](news-sources.md#key-news-watch).

Turning IBKR off also opens the price collector's separate refill allowance, so `dailyBudget`
alone does not bound a keyed run. When the collector finds the broker refused or switched off
and the provider reports a live balance, it may refill every symbol's history with up to 2,000
provider credits per provider day on top of `dailyBudget`; that 2,000 is fixed in the code.
`marketdata.reserveFloor` is the setting that bounds it: the refill spends only what the
provider balance holds above the reserve floor plus the full `dailyBudget`. To cap the refill
at N credits a day, set `reserveFloor` to your plan's daily credits minus `dailyBudget` minus
N. With IBKR off or refused, N = 0 can stop the collector even while ordinary credits
remain: once the provider balance is known, it selects the refill budget rather than falling
back to the ordinary allowance. For the first batch, choose a small explicit symbol list,
preview it, and give refill at least `selectedFallbackCredits` capacity as well as an adequate
ordinary allowance. For example, on a 1,000-credit plan with `dailyBudget: 100`, a two-credit
first batch needs `reserveFloor` no higher than 898 (N = 2), assuming no prior usage. Check
the actual provider balance too: refill preserves the reserve plus the full daily allowance.
The dry-run's `creditsAvailable` is the ordinary allowance, not a promise of refill capacity.
Before the first keyed
run, preview with `scripts/collect-bars.sh --dry-run`: `logs/collect-bars-preview.log` gives
`selectedFallbackCredits` (what the selected symbols could cost) and `creditsAvailable`. Without
`MARKETDATA_API_TOKEN` the collector spends nothing. [Daily price history](price-history.md)
has the full rules.

Budget reporting and request admission reread only `marketdata.dailyBudget` from the process's
existing resolved private config on each budget check. A missing file or omitted field uses the
public default (currently zero credits). An unreadable/malformed file, invalid object, or cap
that is not a non-negative safe integer makes budget checks fail explicitly; the previous cap
is not retained. Other settings, including provider mode, reserve floor, paths and credentials,
keep their existing cached lifetime. Already loaded older code needs normal runtime adoption
before it gains this behavior. A prepared job draft has its own copied config: its cap is read
there, and later edits of the owner's live config do not change that copy. Fresh job preparation
picks up the owner's current settings.

Do not commit this file, owner context, source data or credentials. Secret lookup checks the
process environment, then `<dataDir>/.env` (or the file selected by `DESK_ENV_FILE`), then
the legacy `omlDir/.env` only for missing names. Secret values are never returned or logged.
Environment names: `DESK_ENV_FILE`, `MARKETDATA_API_TOKEN`, `IBKR_TWS_HOST`, `IBKR_TWS_PORT`,
`FLEX_TOKEN`, `FLEX_QUERY_ID`, `FLEX_TRADES_QUERY_ID`, `FRED_API_KEY`, `SEC_USER_AGENT`, `X_BEARER_TOKEN`.

```json
{
  "omlDir": "/path/to/source-directory",
  "universesFile": "/path/to/theme-membership.json",
  "benchmark": "YOUR_COMPARATOR",
  "riskFreeRate": 0.02,
  "marketdata": { "dailyBudget": 20 },
  "ibkr": { "clientId": 4 }
}
```

The example rate and credit allowance are illustrative inputs, not current market facts
or suggested owner limits.

| Source | Used for | Setup |
|---|---|---|
| Daily bars | end-of-day OHLCV and technicals | desk-owned `dataDir/market-history/<symbol>.json`; `scripts/collect-bars.sh` collects from IBKR, with budgeted MarketData fallback; legacy `omlDir/data/market-history` is optional |
| IBKR Flex statements | fallback holdings/lots, historical trades and reported wealth evidence | `<dataDir>/flex/latest.xml` and `trades-latest.xml`; legacy `omlDir/data/` files used only when that desk file is absent |
| IBKR TWS / Gateway (read-only) | live positions, cash, fills, read-only open orders, US quotes, single-expiry options and candles | existing `IBKR_TWS_HOST` / `IBKR_TWS_PORT`; process-unique client id, or an explicitly assigned `DESK_IBKR_CLIENT_ID` |
| MarketData.app | quote/option/candle fallback, broad cached option baskets, earnings | `MARKETDATA_API_TOKEN`; a configured desk allowance and optional provider reserve |
| Theme membership | sector/theme view | optional private `universesFile`, or `bun run themes:refresh` for issuer ETF equity baskets |
| FRED | official macro data | `FRED_API_KEY` for live reads only. By entering your key you accept [FRED’s terms](https://fred.stlouisfed.org/legal/) |
| SEC EDGAR | current 8-K/6-K filing text and exhibits; Form 4/144 and ownership filings | private `SEC_USER_AGENT` for declared identification; cached filings |

Set `sec.contact` in the private `desk.config.json` to your approved SEC role contact,
and include that same contact in `SEC_USER_AGENT`. There is no default contact. Helpers use `scripts/sec-get.ts`. Never put
an owner address or personal email in a request header; the approved role address
is the sole address exception. Shared pacing and existing refusal pauses still apply.

The board adapter uses the private `coplora` object with `url`, `entry`, `keyFile`,
`host` and `folder`. Process overrides are `DESK_COPLORA_URL`, `DESK_COPLORA_ENTRY`,
`DESK_COPLORA_KEY_FILE`, `DESK_COPLORA_HOST` and `DESK_COPLORA_FOLDER`. A board that still goes by an
older name lists it in `aliases`; its variables, links and records are then read under that name too.

## Paid site prices

Before enabling the site, budget for its price stream: opening a page after the US regular
close can spend one MarketData credit per eligible USD holding plus each of these 11 funds:
QQQ, SPY, IWM, RSP, SMH, XLK, HYG, USO, GLD, VGK and EWJ. Duplicate symbols count once.
This uses your configured paid allowance and key, and saves one attempt per symbol and session
shared across tabs and processes. It can happen simply by opening the site, without pressing
a refresh button. Demo mode uses synthetic data. See [site prices](site.md).

## Secrets from 1Password

Optional: [examples/desk-secrets.tpl](../examples/desk-secrets.tpl) contains only `op://`
references with placeholder vault/item names, including `X_BEARER_TOKEN`. Replace the
references in your own chosen template and include every credential/connection value your
installation needs. The public example is not an installation template or a credential file.
Render it yourself with `op inject -f -i <template> -o "$DESK_DATA_DIR/.env"`, replacing
`<template>` with your template path. `-f` replaces the selected output without prompting;
[`op inject`](https://www.1password.dev/cli/reference/commands/inject) defaults to mode
0600. Keep the rendered file and your actual template outside the repository, and do not
print the output. Re-rendering replaces that file: preserve all existing required references.

Jobs continue reading the rendered env file unattended through the usual `secret()` lookup;
there is no runtime `op` dependency, sign-in or automatic rendering. `DESK_ENV_FILE` still
selects an alternative existing file, process environment retains precedence, and missing
names retain the legacy fallback. The legacy importer and job credential filter preserve
`X_BEARER_TOKEN` alongside the previous eight supported names. No private settings, template,
key or 1Password installation is created by this example.

## Use

```sh
cd /path/to/checkout && claude        # or: codex
> /check <paste a post, link or screenshot>   # verdict, plan, logged under its source
> /morning                                    # short daily brief
> /week                                       # weekly plan for market money
```

`/check`, `/morning` and `/week` live in `.claude/commands/`; with Codex, ask in plain words.

`confirm_earnings`: record an issuer-confirmed report date, fiscal period, source HTTPS link and before-open/after-close timing in the private data directory; earnings, symbol and option views prefer it while retaining the provider date/time.

For released periods dated today or earlier in New York, optionally record the company's reported diluted earnings per share (`reportedEPS`) and its adjusted figure (`adjustedEPS`) only when stated in the release. Any result field requires `reportedEPS`; `epsCurrency` defaults to USD for results. Add `consensusEPS` with a named `consensusSource` and HTTPS `consensusUrl`; keep `sourceUrl` pointing to the company's release or filing. Earnings rows then include `issuerResult`, comparing adjusted earnings per share when available, otherwise reported, with the recorded consensus. Differences under half a cent are “in line”; no consensus means no outcome. Provider figures stay unchanged and carry a warning; use `issuerResult` for the beat or miss. A later confirmation replaces the whole period, so repeat result fields you want to retain. Existing date-only confirmations continue to work.

## Running on other subscriptions

The desk is a plain stdio MCP server. Its tools and `AGENTS.md` brief work with any MCP client;
the client's authenticated subscription supplies the model. Claude Code and Codex register it
as in [step 4](#step-by-step); Claude Code needs nothing extra with the default data directory.

For another MCP client, use its stdio server configuration and supply the brief as instructions:

```json
{
  "mcpServers": {
    "desk": {
      "command": "bun",
      "args": ["run", "--silent", "/path/to/checkout/src/server.ts"],
      "env": { "DESK_IBKR_CLIENT_ID": "5", "DESK_DATA_DIR": "/path/to/private-desk-data" }
    }
  }
}
```

Choose distinct broker client ids for concurrent sessions. The `/check`, `/morning` and `/week`
shortcuts are Claude Code commands; elsewhere, ask in plain words.

The job runner selects `claude` by default, or `codex` / `opencode` with `DESK_JOB_ENGINE`.
`DESK_JOB_MODEL` selects the engine's model; OpenCode requires a `provider/model` value.
Under a Coplora shell schedule with no `DESK_JOB_ENGINE`, the job follows `COPLORA_ENGINE`
(with `DESK_JOB_MODEL` when it belongs to that engine, otherwise the default model in `scripts/run-job.sh`, at high effort unless `DESK_JOB_EFFORT` is set); `COPLORA_ENGINE=claude` also overrides an
explicit Codex choice, except for routed Telegram jobs:

```sh
DESK_JOB_ENGINE=codex DESK_JOB_MODEL=gpt-6.1-sol scripts/run-job.sh healthcheck
DESK_JOB_ENGINE=claude DESK_JOB_MODEL=sonnet scripts/run-job.sh healthcheck
DESK_JOB_ENGINE=opencode DESK_JOB_MODEL=zai/glm-5.3-flash scripts/run-job.sh healthcheck
```

Authenticate with each CLI before scheduling. Jobs retain the per-job lock, time cap,
private log, premarket late-start skip, and only desk tools plus web search/fetch. OpenCode
uses a temporary client configuration without external plugins or other MCP servers; its
provider login remains available. For `zai` models the runners use the coding-plan endpoint
with the existing Z.AI login, avoiding the general API endpoint. Other OpenCode subscriptions
use their authenticated provider/model; custom provider configurations are not loaded.
See the [Z.AI OpenCode setup](https://docs.z.ai/devpack/tool/opencode) for plan authentication.

## Files

- `desk.config.json`: public runtime defaults. A file of the same name in the data directory
  contains optional private overrides.
- `$HOME/.oml-desk/`: `desk.config.json` (optional), `owner.md`, `ideas.jsonl`, `notes/*.md`, `state.json`, caches, `logs/marketdata.jsonl`
  (every provider call with credits used), job logs.

The optional Coplora paste sweep reads local upload images only when
`pasteSweep.uploadsDir` names the board upload folder in the private config. Absolute paths
are used directly; relative paths resolve from the desk data folder. There is no installation
upload path built into the public copy. Inline image data does not require this setting.

Without the quickstart's `archiveDir: "archive"`, the default archive is
`~/.local/share/oml-desk-proof/archive`, outside the data folder. Dated study scripts may
write separate outputs there too; see the README before running them.
