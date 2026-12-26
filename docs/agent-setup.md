# Agent setup guide

This guide is for the AI agent (Claude Code, Codex or another) that installs Portfolio Desk for a
person, and later updates it, finds out why something fails, connects a data source or puts a
job on a schedule ([later tasks](#later-tasks)). A person setting it up by hand can read
[setup](setup.md) instead.

The desk and this guide are meant for a frontier model, such as Claude Opus or Codex with
Astra. A smaller model may skip steps or judge badly; if you are one, tell the user so before you
start. Background jobs run on whatever model the user's Claude Code or Codex uses by default,
unless `DESK_JOB_MODEL` names another; Codex jobs run at high effort. The watched-voices job
always runs on Claude Sonnet.

**Fixed steps and the conversation.** Steps 1 to 3 and 5 to 11 are fixed: the same commands in
the same order, each with what success looks like and what to do when it fails. Step 4 is a
conversation with the user. It gives goals and limits, not sentences to read out: say things in
your own words, follow up where an answer is vague, and stop asking once you know enough. Later
steps depend on the answers. Skip what the user didn't choose, so someone with no broker or key
never meets those steps.

**Questions with fixed answers.** Use your client's own multiple-choice question when it has
one; otherwise give a short numbered list. Put the answer you recommend first, ask at most three
or four questions at a time, and always allow "skip" and "not sure".

**An interrupted setup.** Before step 1, look at what already exists: the checkout
(`test -f src/server.ts`), the data folder (`ls -A ~/.oml-desk`), the names in `.env` (the
presence check in step 6), `desk.config.json` (the config check in step 7), `owner.md`, and the
registration (step 9). Read the existing `desk.config.json` and `owner.md`, but never `.env`.
Continue from the first step whose result is missing. Don't ask again what those files already
answer, and overwrite nothing. A change to an existing file needs the user's yes to the change
you show them.

The commands are for Bash or zsh, run from the checkout unless a step says otherwise. While you
do this work, you are an installer: the market brief in [AGENTS.md](../AGENTS.md) applies only
once you are done, so give no market views and no advice now.

## Hard rules

1. **Never ask for a key, token or password in the chat.** Name the line in the private `.env`
   file and let the user fill it in with their own editor. Check only that a value is present,
   with the command in step 6. Never print, read or open that file with a tool, because what you
   read goes to your AI provider.
2. **The broker connection is read-only.** Ask the user to tick IBKR's read-only API setting.
   Never turn on order sending, including paper orders.
3. **Never place an order**, live or paper.
4. **Install no schedule** (cron, systemd, launchd or any other) without the user's yes in this
   conversation. Setup works without one.
5. **Spend no paid data credits without asking.** Keep `marketdata.dailyBudget` at 0 until the
   user names a number, set `marketdata.reserveFloor` before any run with a MarketData key, and
   preview a price collection before running it.
6. **SEC filings stay off until both SEC settings are in** (step 7): `SEC_USER_AGENT` in `.env`
   and the same address in `sec.contact`. Until then the desk sends no SEC request and says
   which setting is missing. Never fill them with an example address or one the user doesn't
   own: a refused SEC request pauses every SEC read on the machine for 24 hours.
7. **Private files stay in the data folder**, with mode 600 for files and 700 for the folder.
   Never put them in the checkout or commit them.
8. **Change no tracked file in the checkout**, including `.mcp.json`. `git status --short` must
   print nothing when you finish.

## 1. Check the platform and tools

```sh
uname -s
git --version
bun --version
command -v bash
command -v timeout || command -v gtimeout
command -v flock
command -v claude; command -v codex
```

**Success:** `uname -s` prints `Linux` (WSL2 also prints `Linux`) or `Darwin`; Bun is 1.3.9 or
later; `timeout` (or `gtimeout`) and `flock` are found; at least one of `claude` and `codex` is
found. You are running in one of them, so it is signed in.

**When it fails:**

- Native Windows (`uname` missing, or `MINGW`, `MSYS` or `CYGWIN`): stop. The desk doesn't run
  there; WSL2 works.
- No Bun, or an older one: tell the user the desk needs Bun 1.3.9 or later from
  [bun.sh](https://bun.sh/), and ask before you run its installer.
- macOS without `timeout` or `flock`: ask before you run `brew install coreutils flock`.
- `rg` (ripgrep) is needed only for the test suite.

## 2. Clone and install

If the current folder already holds the desk, skip the clone:

```sh
test -f src/server.ts && test -f docs/agent-setup.md && echo "in a checkout"
```

Otherwise:

```sh
git clone https://github.com/lamosty/portfolio-desk.git portfolio-desk
cd portfolio-desk
```

Then, in the checkout:

```sh
bun install
git status --short
pwd
```

**Success:** `bun install` ends with a line like `132 packages installed` and exits 0;
`git status --short` prints nothing. Note the absolute path `pwd` prints; step 9 needs it.

Before `bun install`, Claude Code may show a Stop hook error about a missing package. The
checkout's hook needs the installed packages, and the error goes away after the install.

**When it fails:** a network error usually passes on a second try. Anything else, show the user
the last lines of the output and stop.

## 3. Run the demo first

The demo makes up a whole desk in a temporary folder and serves it on a local web page. It uses
no keys, no broker and no network, and sends nothing to the SEC. Showing it first lets the user
see what they are installing.

Check that the port is free, then start the server in the background:

```sh
curl -s -o /dev/null http://127.0.0.1:4747/ && echo "port 4747 is in use"
DESK_DEMO=1 DESK_WEB_PORT=4747 bun run src/web/server.ts
```

**Success:** within a few seconds it prints
`oml-desk web listening at http://127.0.0.1:4747 (synthetic demo)`, and
`curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4747/` prints `200`. Tell the user to
open <http://127.0.0.1:4747>, and that every figure there is made up. If they work on another
computer, they need a tunnel first: `ssh -L 4747:127.0.0.1:4747 <this-host>`.

When they have seen it, stop the server by the PID you started. Each run leaves a folder of
about 5 MB named `oml-desk-demo-*` in the system temp directory.

**When it fails:** if the port is in use, pick another one for both `DESK_WEB_PORT` and the
address. If the server stops with an error, show the user its first lines.

## 4. The setup conversation

Five short parts, in this order. Nothing is written until part 5 ends with the user's yes.
Throughout: keys go into a private file the user edits themselves, never into the chat; give no
advice about their money; invent no limits or preferences; an answer they skip stays open.

### 4.1 What they want to use it for

**Goal:** know which parts of the desk to set up. This is a fixed choice, and several answers
are allowed:

1. Their own holdings: what they hold, how it is doing, what to change.
2. Checking a stock, a post or an idea before they buy.
3. A daily read of the market and their portfolio.
4. Options.
5. Crypto.

Say with the first choice, not afterwards: the desk reads holdings only from an IBKR account.
Without one, it can't see what they hold, and you can only note in `owner.md` what they tell you.

### 4.2 What data, and how to connect it

**Goal:** for each use they chose, they pick the sources it needs and know what each one means.
Offer only the sources their uses need. Give each one in a line: what it gives, what it costs,
what they have to do, and what stays empty without it. Ask which they want, and whether they
already have the account or key.

| Source | Gives | Costs | They do | Empty without it |
|---|---|---|---|---|
| IBKR TWS or IB Gateway | Holdings, cash, fills, US quotes, options, price history | Nothing extra; needs their IBKR account and its market-data subscriptions | Run TWS or Gateway, switch on the API with Read-Only ticked | Live holdings; with no MarketData key either, most prices, charts and options |
| MarketData.app key | Quotes, options, earnings, price history | A paid plan with daily credits; the desk spends only the allowance they set | Get a key and know the plan's daily credits | Without a broker, most prices, charts and options |
| IBKR Flex statements | Statement holdings, trade history | Nothing extra | Create a Flex token and two Flex queries in IBKR's portal | History of past trades; holdings when the broker isn't connected |
| FRED key | Official US macro series | Free | Ask the St. Louis Fed for a key and accept its terms | The US series in macro answers |
| SEC filings | Filings, company facts, insider trades | Free | Give a contact address (part 4.3) | Filings and insider trades |
| X through their Grok login | Posts from X accounts they choose, read by xAI's Grok when the X read runs | Their own Grok subscription | Install and sign in to the `grok` command, and list the accounts to follow | X posts |
| X API key | Posts from accounts they choose | Paid for each page of posts | Buy access from X and set a spending limit ([X feed](x-feed.md)) | X posts |
| Public crypto sources | Prices, funding, options and on-chain readings | Free; some only for personal, non-commercial use | Nothing; they are on by default | Crypto readings |

Which sources fit which use:

- **Their own holdings:** IBKR TWS or Gateway, and Flex statements. IBKR is the only broker built
  in; another broker needs an adapter, so say that plainly.
- **Checking a stock or a post:** a price source (IBKR or MarketData), SEC filings, and X if
  posts are what they check.
- **A daily read:** a price source, FRED and SEC filings; X if they want it.
- **Options:** IBKR, or MarketData. Pricing a single contract needs saved IBKR contract details,
  even with a MarketData key.
- **Crypto:** the public crypto sources, which need nothing.

Five sources are off by default; mention one only when the user's uses touch it. Switch it on
only if they choose it after hearing its terms, from the README's
[sources and their terms](../README.md#sources-and-their-terms):

- **Grok X search:** it searches X under the user's own Grok login and subscription, under xAI's
  terms.
- **Yahoo Finance extras:** automated access needs Yahoo's permission. It is not a price source
  for checking stocks: without IBKR or MarketData, most prices, charts and price history stay
  empty even with Yahoo on. It adds extras, such as fallback prices on the dashboard and the VIX
  curve. Never offer it as an alternative to IBKR or MarketData.
- **Global X fund holdings:** not cleared. No US terms of use were found, and the site refused
  automated requests.
- **Project Eleven's list of bitcoin addresses with exposed keys:** no licence was found for the
  list.
- **DTCC credit-swap trades:** only if they are permitted; both sites refused automated requests.

**Done when:** each source is marked as wanted with an account or key, wanted but not yet
available, or not wanted.

### 4.3 Company filings from the SEC

**Goal:** an informed yes or no to SEC filings.

The user needs to hear four things:
- Filings give the desk filing text and exhibits, company financial facts and insider trades.
- The SEC asks every automated client to name a contact.
- The address must be on a domain they own. The desk refuses common personal addresses such as
  Gmail, iCloud or Outlook, and example addresses count as none.
- If they skip it, the desk sends no SEC request, and filings and insider trades stay empty
  until they add an address later. Everything else works.

**Done when:** they have chosen a name and address for the `.env` line, or chosen to skip.

### 4.4 About them

**Goal:** a first `owner.md` in their own words. The agent reads it at the start of every
session, so it should hold what decides advice later:
- the currency they count in and the country where they pay tax;
- what the money is for, and when they might need it;
- how far the portfolio could fall before they would sell;
- what they hold elsewhere that the desk won't see;
- anything they want or refuse.

This part is free conversation. When an answer is vague ("long term", "medium risk"), ask one or
two natural follow-ups, such as how many years, or what a fall of a fifth would mean to them.
Note their exact words. If they don't know, write that; don't fill it in.

### 4.5 Read back and confirm

**Goal:** their yes to a plan they understand. Give a short summary:
- what they will use the desk for, and the sources chosen;
- what each source costs, with paid credits a day (0 unless they named a number);
- what they still have to do themselves: each `.env` line, the API setting, the Flex queries;
- the defaults you will use unless they object: the S&P 500 fund SPY as the comparator, and the
  research archive inside the data folder;
- what `owner.md` will say, in their words.

**Done when:** they say yes to the plan as it now stands. If they change something, show the
changed lines and ask again; a change alone is not a yes. Write `desk.config.json` and `owner.md`
(steps 7 and 8) only after that yes.

## 5. Create the private data folder

Use the default folder, `~/.oml-desk`. The checkout's `.mcp.json` already points Claude Code at
it, so no extra registration is needed there. Use another folder only if the user asks for one,
and then use it in every step below.

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
ls -A "$DESK_DATA_DIR" 2>/dev/null
umask 077
mkdir -p -m 700 "$DESK_DATA_DIR"
chmod 700 "$DESK_DATA_DIR"
stat -c '%a %n' "$DESK_DATA_DIR" 2>/dev/null || stat -f '%Lp %N' "$DESK_DATA_DIR"
```

**Success:** `ls -A` prints nothing (a new folder), and `stat` prints `700` and the path.

Claude Code and Codex run each command in a fresh shell, so the export is lost after this
command. Every later command that uses `$DESK_DATA_DIR` starts with the same export, as the
commands below do. Change the path in each one if the user chose another folder.

**When it fails:**

- `ls -A` lists files: an earlier or interrupted setup lives there. Overwrite nothing. If they
  aren't from this setup, list the file names to the user and ask whether to keep that desk.
  Then continue as described under "An interrupted setup" at the top.
- On macOS, keep the folder on a real path under the home folder. `/tmp` and `/var` are links
  there, and the stores refuse them.

## 6. Let the user fill in the private `.env` file

Skip this step if the user chose no source with a line here and skipped the SEC. Otherwise
create `$DESK_DATA_DIR/.env` with the two comment lines at the top and only the blocks for the
sources they chose, values empty, and give it mode 600. You fill in only `IBKR_TWS_HOST` and
`IBKR_TWS_PORT`, and only when their gateway isn't on this computer at port 4001. For the X read
through Grok there is no line: they sign in to the `grok` command themselves.

```sh
# Portfolio Desk private settings. Fill in only what you have; leave the rest empty.
# Never commit this file or paste its values into a chat.

# MarketData.app key, for prices and options without a broker
MARKETDATA_API_TOKEN=

# IBKR TWS or Gateway socket. Empty means 127.0.0.1 and port 4001.
# IBKR's usual ports: Gateway 4001 live and 4002 paper, TWS 7496 live and 7497 paper.
IBKR_TWS_HOST=
IBKR_TWS_PORT=

# IBKR Flex Web Service, for statements and trade history
FLEX_TOKEN=
FLEX_QUERY_ID=
FLEX_TRADES_QUERY_ID=

# FRED key, free from the St. Louis Fed, for official US macro data
FRED_API_KEY=

# SEC identification: a name and an address on a domain you own
SEC_USER_AGENT=

# Optional paid X API token
X_BEARER_TOKEN=
```

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
chmod 600 "$DESK_DATA_DIR/.env"
```

Then tell the user exactly which lines to fill in and where the file is, for example: "Open
`~/.oml-desk/.env` in your editor, put your MarketData key after `MARKETDATA_API_TOKEN=` and your
name and SEC address after `SEC_USER_AGENT=`, save, and tell me when you're done." The form is
`NAME=value`, one per line, quotes allowed. An empty value counts as not set.

If they chose IBKR, also ask them to open the API settings in TWS or IB Gateway, enable socket
clients, tick Read-Only API and check the port.

When they say they're done, check which names have a value. This prints names only; keep the
names they chose and drop the rest from the list:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
for n in MARKETDATA_API_TOKEN IBKR_TWS_HOST IBKR_TWS_PORT FLEX_TOKEN FLEX_QUERY_ID FLEX_TRADES_QUERY_ID FRED_API_KEY SEC_USER_AGENT X_BEARER_TOKEN; do
  if grep -Eq "^[[:space:]]*(export[[:space:]]+)?${n}[[:space:]]*=[[:space:]]*(\"[^\"]|'[^']|[^[:space:]#\"'])" "$DESK_DATA_DIR/.env"; then echo "${n}: filled in"; else echo "${n}: empty"; fi
done
env | cut -d= -f1 | grep -xE 'MARKETDATA_API_TOKEN|FLEX_TOKEN|FRED_API_KEY|SEC_USER_AGENT|X_BEARER_TOKEN'
```

**Success:** the names the user meant to fill in say `filled in`. The second command prints any
of those names already set in the shell's environment; a value there wins over the file.

**When it fails:** a name the user filled in still says `empty`: ask them to check the line
starts with the exact name and an equals sign. Don't ask what they typed.

## 7. Write `desk.config.json`

Write `$DESK_DATA_DIR/desk.config.json` from the choices the user confirmed in part 4.5, then
give it mode 600. Include only the fields their choices need. This example is for a user without
a broker, without a MarketData key, and with an SEC address:

```json
{
  "benchmark": "SPY",
  "archiveDir": "archive",
  "ibkr": { "enabled": false },
  "marketdata": { "dailyBudget": 0 },
  "sec": { "contact": "desk@example.org" }
}
```

- `benchmark`: the fund the desk's ideas are graded against, `SPY` unless the user named
  another. It doesn't change what the account's return is compared with: that is
  `wealth.comparators`, which stays SPY and QQQ until it is set too.
- `archiveDir: "archive"` keeps the research archive inside the data folder.
- `ibkr.enabled: false` when no TWS or Gateway runs, so the desk never tries `127.0.0.1:4001`.
  Leave it out when they have one.
- `marketdata.dailyBudget`: credits a day for ordinary paid requests. Keep 0 until the user names
  a number.
- `marketdata.reserveFloor`, needed whenever there is a MarketData key: with IBKR off or
  refusing, the price collector can refill history with up to 2,000 credits a day on top of
  `dailyBudget`. Set `reserveFloor` to the plan's daily credits minus `dailyBudget` minus the
  refill credits the user allows; allowing 0 turns the refill off. If the user doesn't know
  their plan's daily credits, ask them to leave the key empty until they do.
- `sec.contact`: the same address the user put in `SEC_USER_AGENT`, in place of the example.
  Some SEC reads send only this address, and only when it matches.
- Sources that are off by default, only for those the user chose after hearing their terms:
  `"ownTermsSources": ["yahoo"]` (or `"global-x"`, `"project-eleven"`; an unknown value stops the
  configuration loading); `"grokX": { "enabled": true, "handles": [...] }` with the X accounts they
  named; DTCC needs a `creditSwaps.names` list ([setup](setup.md#configuration-and-data-sources)
  gives its shape).
- The X API, only if they chose it: `xFeed` with `enabled`, `handles` (1 to 25 accounts,
  without `@`), `monthlyBudgetUsd` (their number, at most 1000) and `cadenceMinutes`
  ([X feed](x-feed.md) has the rules). Without it nothing is collected.
- `timeZone` (optional): an IANA zone such as `Europe/Berlin`; otherwise the machine's own zone.
- Reporting stays in US dollars unless `wealth.comparators` names another currency. For a user
  who counts in euros:
  `"wealth": { "comparators": { "currency": "EUR", "primary": { "symbol": "VT", "currency": "USD" }, "nasdaq": { "symbol": "QQQ", "currency": "USD" }, "secondary": { "symbol": "SPY", "currency": "USD" } } }`.
  The exchange rates come from the broker's statement and price history, so without IBKR there
  is no account return to compare and the block can wait. Record the user's currency in
  `owner.md` either way.

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
chmod 600 "$DESK_DATA_DIR/desk.config.json"
bun -e 'import { config } from "./src/config"; const c = config(); console.log(JSON.stringify({ dataDir: c.dataDir, benchmark: c.benchmark, broker: c.ibkr.enabled !== false, dailyBudget: c.marketdata.dailyBudget, reserveFloor: c.marketdata.reserveFloor, archive: c.archiveDir }))'
```

**Success:** one line of JSON with the data folder and the values you wrote.

**When it fails:** a JSON syntax error or a message starting `Invalid desk.config.json` names
what to fix.

Then check the SEC contact. This prints only whether it is ready:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
bun -e 'import { secret } from "./src/config"; import { secIdentificationConfigured, publicSecUserAgent } from "./src/data/sec"; let ready = false; try { ready = secIdentificationConfigured() && !publicSecUserAgent(secret("SEC_USER_AGENT")).includes("no public contact configured"); } catch {} console.log(ready ? "SEC contact: ready" : "SEC contact: not ready")'
```

**Success:** `SEC contact: ready`.

**When it fails:** `not ready` means `SEC_USER_AGENT` is empty, holds an example or personal
mail address, or `sec.contact` is missing or different. If the user chose filings, ask them to
fix the line or the address. If they skipped the SEC, `not ready` is the expected answer: the
desk then sends no SEC request, says which setting is missing, and everything that doesn't need
filings works. Filings stay off until both settings are in.

## 8. Write a first `owner.md`

`whats_new` gives this file whole to the agent at the start of every session. Write it after the
yes in part 4.5, from parts 4.1 and 4.4, in the user's own words: quote them where you can, and
date it. Mark anything that is a default rather than their choice as not confirmed, and leave
unanswered questions open. Invent no limits or preferences, and add no advice.

```markdown
# About me

Written at setup on YYYY-MM-DD from my answers. "Not confirmed" marks a default, not my choice.

## What I use the desk for
- ...

## Money and accounts
- Currency I count in: ...
- Accounts the desk can see: ...
- What I hold elsewhere, which the desk can't see: ...

## Residency and tax
- I pay tax in: ... (as of YYYY-MM-DD)

## What the money is for, and when I may need it
- ...

## How far it could fall before I would sell
- "..."

## What I want and what I refuse
- ...

## Preferences
- Comparator: SPY (not confirmed)
- Open questions: ...
```

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
chmod 600 "$DESK_DATA_DIR/owner.md"
```

**Success:** the file exists with mode 600 and holds no key or account number.

## 9. Register the MCP server

**Claude Code with the default folder:** nothing to add. The checkout's `.mcp.json` registers
`desk`. Don't run `claude mcp add desk`, which registers it twice.

```sh
claude mcp get desk
```

**Success:** `Scope: Project config (shared via .mcp.json)`. The status reads `Pending approval`
until the user starts `claude` in the checkout and approves the server, then `Connected`.

**Claude Code with another folder:** register a local entry with absolute paths:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
claude mcp add desk --transport stdio --env DESK_DATA_DIR="$DESK_DATA_DIR" -- bun run --silent "$PWD/src/server.ts"
```

**Success:** `claude mcp get desk` shows `Scope: Local config` and your `DESK_DATA_DIR`. Claude
Code also warns that `desk` is defined in two scopes; the local entry is the one in use. Don't
remove the project entry as the warning suggests: that edits the tracked `.mcp.json`.

**Codex:** registration is global, for every folder:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
codex mcp add desk --env DESK_DATA_DIR="$DESK_DATA_DIR" -- bun run --silent "$PWD/src/server.ts"
```

Then give the desk's tools 30 minutes, so slow first SEC reads don't time out. Don't open Codex's
`config.toml` or run `codex mcp list`: both can show you keys for the user's other tools. This
command adds the one line under `[mcp_servers.desk]`, prints nothing and is safe to run twice:

```sh
bun -e '
import { readFileSync, writeFileSync } from "node:fs";
const file = (process.env.CODEX_HOME || process.env.HOME + "/.codex") + "/config.toml";
const text = readFileSync(file, "utf8"), desk = /^\[mcp_servers\.desk\]$/m;
const own = text.split(desk)[1]?.split(/^\[/m)[0] ?? "";
if (!/^tool_timeout_sec/m.test(own)) writeFileSync(file, text.replace(desk, "$&\ntool_timeout_sec = 1800"));
'
codex mcp get desk
```

**Success:** `codex mcp get desk` shows `enabled: true` and `tool_timeout_sec: 1800`.

**Either client:** each session picks its own broker client ID. To fix one, add
`--env DESK_IBKR_CLIENT_ID=<number>`; sessions running at the same time need different numbers.

## 10. Verify

**The server starts.** This starts the desk, lists its tools and calls none of them:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
bun -e 'import { Client } from "@modelcontextprotocol/sdk/client/index.js"; import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"; const client = new Client({ name: "setup-check", version: "1.0" }); await client.connect(new StdioClientTransport({ command: "bun", args: ["run", "--silent", "src/server.ts"], env: { ...process.env } })); const { tools } = await client.listTools(); console.log(`desk server started with ${tools.length} tools`); await client.close();'
```

Success: `desk server started with 38 tools` (the count can change between versions).

**First data.** Theme memberships are free public reads:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
bun run themes:refresh
```

It takes about two minutes and prints nothing until it ends. With default settings the result
is partial, with some themes under `unsupportedThemes`, because their sources are off. If a
provider asks it to pause, rerun after the printed pause, or build what answers with
`bun scripts/build-themes.ts --allow-unavailable`.

Prices, only if they chose IBKR or a MarketData key. Preview first:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
scripts/collect-bars.sh --dry-run --symbols SPY,PEP --limit 2
```

With a broker only, the real run (the same command without `--dry-run`) costs nothing. With a
MarketData key, read `selectedFallbackCredits` and `creditsAvailable` in
`$DESK_DATA_DIR/logs/collect-bars-preview.log`, tell the user what it could cost and run it only
on their yes. Without either source, the collector stops with "No price source is configured".

Flex, only if they chose it and filled in its lines. This fetches IBKR statements and trade
history; with a line missing, it names the missing settings:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
bun scripts/fetch-flex.ts all
```

X through Grok, only if they chose it. This calls nothing and writes nothing:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
bun scripts/grok-x.ts --dry-run
```

Its second line should read `Program: found; signed in: yes`; `not found` or `signed in: no`
means the user still has to install or sign in to the `grok` command.

**The tool check.** With a MarketData key and a `dailyBudget` above 0, ask first, because it can
spend credits within that allowance. It refuses the live folder, so it runs on a copy, takes
about a minute and writes a test idea and note into the copy:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
cp -a "$DESK_DATA_DIR" "$HOME/desk-smoke-copy"
DESK_DATA_DIR="$HOME/desk-smoke-copy" DESK_IBKR_CLIENT_ID=91 scripts/smoke.sh
```

It prints one line per tool and a summary such as `26 OK, 8 skipped, 4 FAIL`. Eight tools are
always skipped. On a correct install, expect these and nothing else to fail:

- `account`, without a broker connection or Flex statements;
- `option_chain`, without a broker or a key with credits allowed;
- `options_calc`, without a broker: it needs saved IBKR contract details even with a key;
- `insiders` and other tools that need filings, while the SEC settings are not both in or SEC
  reads are paused.

The exit code is 1 whenever anything fails. Any other failure is a real problem: the check hides
tool output, so call that tool in a fresh desk session to see its error. Remove the copy when
you're done: `rm -rf "$HOME/desk-smoke-copy"`. If you aren't allowed to delete it, give the user
that command and say why: the copy holds their `owner.md`.

**A first job (optional, uses the user's AI subscription; ask first).** This runs a short check
with Claude, or with Codex when `DESK_JOB_ENGINE=codex` is set:

```sh
export DESK_DATA_DIR="$HOME/.oml-desk"
scripts/run-job.sh healthcheck
```

It prints `done:` and the log path. Without a broker its verdict is `FAIL No account data`,
which only says there is no account to read yet. If it prints nothing and exits with code 127,
the runner did not find `claude` or `codex`; the newest `job-healthcheck-*.log` in
`$DESK_DATA_DIR/logs` holds the reason.

**Nothing changed in the checkout:** `git status --short` prints nothing.

## 11. Tell the user what works and what is missing

Close with a short, plain summary:

- **Works:** for example, the demo, the private folder and files, the registered server, theme
  memberships, prices from the named source, the tool check with its expected failures.
- **Still missing:** each gap with the one thing that fills it, such as "add your MarketData key
  after `MARKETDATA_API_TOKEN=` in `~/.oml-desk/.env`" or "set an SEC address on your own
  domain".
- **Not set up:** schedules ([scheduling jobs](jobs.md#scheduling-jobs), only on their yes),
  Telegram notices ([Telegram](telegram.md)), and the parts that need Coplora, which isn't public
  yet (README, "What needs Coplora").
- **Next**, matched to the uses they chose: start a fresh session in the checkout (in Claude
  Code, approve the `desk` server when asked). For a stock or a post, type `/check` and paste it;
  for a daily read, `/morning`; for the coming week, `/week`. In Codex, ask the same in plain
  words. The first call is `whats_new`, which says what coverage is still missing. A session
  works without the SEC; filings stay off until both SEC settings are in.

Remind them once that the desk never trades on its own, and nothing it says is investment
advice.

## Later tasks

The sections below answer the README's prompts for later. Each one runs in the checkout, with
the hard rules above. Every command that uses `DESK_DATA_DIR` starts with its export, as in step
5 (`export DESK_DATA_DIR="$HOME/.oml-desk"` for the default folder). The step numbers refer to
the setup steps above.

### Update to a newer version

1. Make sure the checkout is clean and see what is new:

   ```sh
   git status --short
   git rev-parse --short HEAD
   git fetch
   git log --oneline HEAD..@{u}
   ```

   **Success:** `git status --short` prints nothing, and the log lists the new commits. Note the
   commit id `rev-parse` printed. An empty log means the desk is already up to date: say so and
   stop.

   **When it fails:** if `git status` lists files, the checkout was changed by hand. Show the
   user the list and ask what to do; never stash, reset or discard them. "No upstream" means the
   checkout doesn't track a remote branch: ask the user where updates come from.

2. Ask the user to stop the dashboard if it runs, and to close other desk sessions. The new code
   should not start while old processes still write. If they scheduled jobs, don't update while
   one runs: `pgrep -f scripts/run-job.sh` prints nothing when none does.

3. Update and install:

   ```sh
   git pull --ff-only
   bun install
   git status --short
   ```

   **Success:** the pull fast-forwards, `bun install` exits 0 and `git status --short` prints
   nothing.

   **When it fails:** if the pull refuses because the histories differ, stop and show the user
   `git log --oneline @{u}..HEAD`. Don't merge or rebase without their yes.

4. Tell the user in a few lines what changed, from `git log --oneline <old id>..HEAD`. If
   `git diff --stat <old id> HEAD -- README.md AGENTS.md docs/agent-setup.md` lists those files,
   read what changed in them: a change to "What leaves this machine" in the README, or to the
   hard rules here, is worth telling the user in one sentence.

5. Run the server-start check from step 10 and the config check from step 7. Then the user
   starts a fresh session: each session starts its own desk server, so an open session keeps
   the old code. Restart the dashboard if they use it. Scheduled jobs use the new code on their
   next run.

### Find out why something doesn't work

Start from what the user saw: the tool, job or page, and the exact message. Then run only the
checks that bear on it, in this order, and stop at the first one that explains it.

1. **Settings.** The `.env` presence check from step 6, the config check and the SEC check from
   step 7.
2. **SEC pause.** After a refused SEC request the desk pauses all SEC reads on the machine:

   ```sh
   bun -e 'import { politeSourcePause } from "./src/data/polite-http"; const p = politeSourcePause("www.sec.gov"); console.log(p ? `SEC reads paused until ${new Date(p.until).toISOString()} (status ${p.status})` : "SEC reads: not paused")'
   ```

   A pause ends by itself at the printed time. Fix the contact first (step 7), then wait.
3. **Broker.** With TWS or Gateway running, this asks it for its clock and nothing else:

   ```sh
   DESK_IBKR_CLIENT_ID=92 bun scripts/broker-status.ts
   ```

   It prints one line ending in `connected`, `disconnected` or `unreachable`, and always exits
   0. `unreachable` means wrong host or port, the API is switched off, or the gateway isn't
   running. `disconnected` with the same broker user signed in elsewhere is IBKR's own limit,
   not a desk fault.
4. **Registration.** `claude mcp get desk` or `codex mcp get desk` (step 9). Tools added or
   changed since the session started appear only in a fresh session.
5. **Server.** The server-start check from step 10.
6. **Logs.** The newest files in the data folder's `logs`:

   ```sh
   export DESK_DATA_DIR="$HOME/.oml-desk"
   ls -t "$DESK_DATA_DIR/logs" | head -5
   ```

   Read only the end of the one that matches, for example with `tail -n 40`. Logs hold the
   user's research, so read no more than you need.
7. **Coverage.** In a desk session, `whats_new` names what account, history and owner context is
   still missing.
8. **Every tool once.** The tool check from step 10, on a copy, with its conditions.

Messages that have a known cause:

- "No price source is configured": no broker and no MarketData key. See "Connect a broker or
  data key".
- `FAIL No account data` from the health check: no broker connection or Flex statements yet.
- `scripts/run-job.sh` prints nothing and exits 127: it didn't find `claude` or `codex`. The
  newest `job-*.log` in `logs` holds the reason.
- A scheduled job stops with "command not found": `bun`, `claude` or `codex` lives outside the
  folders a scheduler sees (see "Put a job on a schedule", step 3).
- `Pending approval` for `desk` in Claude Code: start `claude` in the checkout and approve the
  server.
- "Conflicting scopes" for `desk` in Claude Code: expected with another data folder (step 9).
- A desk tool times out in Codex: `tool_timeout_sec = 1800` is missing (step 9).
- The first `market` call takes about a minute: that is normal.
- `Invalid desk.config.json`: the message names the field to fix.

If none of this explains it, tell the user what you checked, what each check printed and the
exact error. Don't change tracked files to work around it (hard rule 8).

### Connect a broker or data key

Each source follows the same pattern. First give the user the source's line from the table in
part 4.2: what it gives, what it costs, what they have to do. Then add its empty lines to
`$DESK_DATA_DIR/.env` if they are missing, and the user fills them in themselves (hard rule 1).
Run the presence check from step 6, change only the named fields in `desk.config.json` and show
the user the change. Run the config check from step 7, then test the source. Desk sessions see
the new source only after a fresh start.

**MarketData key.** Ask how many credits a day their plan gives and how many a day the desk
may spend. The user fills in `MARKETDATA_API_TOKEN`. Set `marketdata.dailyBudget` to their
number and `marketdata.reserveFloor` as in step 7, before anything runs with the key. Test with
the price preview from step 10, and run the real collection only on their yes. Opening the
dashboard after the US close also spends credits ([paid site prices](setup.md#paid-site-prices)).

**IBKR TWS or Gateway.** Ask the user to enable socket clients in its API settings, tick
Read-Only API and note the port. If it isn't on this computer at port 4001, they fill in
`IBKR_TWS_HOST` and `IBKR_TWS_PORT`. Remove `"ibkr": { "enabled": false }` from
`desk.config.json` if setup wrote it. With several accounts, `ibkr.account` names the one the
desk reads. Test with the broker check from "Find out why something doesn't work"; success is
`connected`. A broker-only price collection
(`scripts/collect-bars.sh --symbols SPY,PEP --limit 2`) costs nothing. In a fresh desk session,
`account` then reads the holdings.

**IBKR Flex statements.** The user creates the Flex queries in IBKR's portal
([Flex statements](data.md#ibkr-flex-statements) says which sections), then fills in
`FLEX_TOKEN`, `FLEX_QUERY_ID` and `FLEX_TRADES_QUERY_ID`. Test with
`bun scripts/fetch-flex.ts all`. A report that is still being generated is reported as such;
try again a few minutes later.

**FRED key.** Free from the St. Louis Fed; the user fills in `FRED_API_KEY`. It enables
official US macro series for `macro`.

**SEC contact.** As in step 7: both settings, then the SEC check.

**X through Grok.** Off by default. Connect it only after the user has heard xAI's terms and
chosen it. They install and sign in to the `grok` command; you add `grokX` with `enabled: true`
and the `handles` they name (step 7). Test with the Grok dry run from step 10.

**X API token.** `X_BEARER_TOKEN` is paid for each page of posts. Read [X feed](x-feed.md) with
the user, connect it only on their yes, and set `xFeed` with their monthly budget (step 7).

**A source that is off by default** (Yahoo extras, Global X holdings, Project Eleven's list,
DTCC trades): give its terms from part 4.2 and the README first, and switch it on (step 7) only
on the user's choice.

### Put a job on a schedule

Install a schedule only on the user's yes to the job, its times and the scheduler (hard rule
4). Show them what you will install before you install it.

1. **Choose the job and say what it costs.** Jobs are the prompts in `jobs/`;
   [background jobs](jobs.md#background-jobs) says what each does and when it is meant to run.
   Every run uses the user's AI subscription, and some spend data credits: premarket and
   postclose aim at about 25 credits a run, research at about 35. A weekday schedule also runs
   on US market holidays.
2. **Run it once by hand, with their yes:** `scripts/run-job.sh <job>`, or
   `DESK_JOB_ENGINE=codex scripts/run-job.sh <job>` for Codex. Success is `done:` and a log
   path; the job's verdict is the last line of that log.
3. **Check what the scheduler will find.** It doesn't load the user's shell settings; the runner
   adds `~/.local/bin` and `~/.bun/bin` to the path itself.

   ```sh
   command -v bun claude codex
   ```

   Each program the job needs must be in `~/.local/bin`, `~/.bun/bin`, `/usr/bin` or `/bin`.
   If one isn't, tell the user; a job would stop with "command not found".
4. **Install it with one scheduler**, following [scheduling jobs](jobs.md#scheduling-jobs):

   - **Linux with systemd:** copy `ops/systemd/desk-premarket.service` and `.timer` to
     `~/.config/systemd/user/`. In the copied service, set `WorkingDirectory`, `ExecStart`,
     `DESK_DATA_DIR` and `DESK_JOB_ENGINE` to absolute paths and the user's engine before you
     enable anything. For another job, copy both files under a new name and change the job name
     and `OnCalendar`. Then run `systemctl --user daemon-reload` and
     `systemctl --user enable --now desk-premarket.timer`.
     Success: `systemctl --user list-timers desk-premarket.timer` shows the next run. User
     timers run only while the user is signed in unless lingering is on:
     `loginctl show-user "$USER" --property=Linger` prints `Linger=yes` when it is. On a machine
     they sign out of, ask before you run `loginctl enable-linger "$USER"`.
   - **cron:** show the user the lines from [crontab](jobs.md#crontab) with absolute paths, plus
     `DESK_JOB_ENGINE=codex` for Codex. Keep the existing table: add the lines with
     `(crontab -l 2>/dev/null; printf '%s\n' '<line 1>' '<line 2>') | crontab -`. Success:
     `crontab -l | grep run-job.sh` shows the new lines. Don't print the whole table: it can hold
     keys for the user's other programs.
   - **macOS with launchd:** write the plist from [macOS with launchd](jobs.md#macos-with-launchd)
     with the user's full home path, then `launchctl bootstrap`. `launchctl kickstart` runs it
     once at once, which costs a run: ask first.

5. **Check the first scheduled run** afterwards: the newest `job-<job>-*.log` in
   `$DESK_DATA_DIR/logs`, and its line in `logs/runs.jsonl`. The runner prevents overlapping
   runs and stops one after 55 minutes.

To remove a schedule, with the user's yes: `systemctl --user disable --now <name>.timer`;
`crontab -l | grep -v 'run-job.sh <job>' | crontab -` (first show the user the lines it removes, with
`crontab -l | grep 'run-job.sh <job>'`);
or `launchctl bootout "gui/$(id -u)/<label>"`.
