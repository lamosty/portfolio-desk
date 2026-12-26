# Portfolio Desk

AI portfolio management you run yourself. The agents research and size every idea; you decide every trade.

Portfolio Desk connects an AI agent, such as Claude Code or Codex, to your broker account, market
data and a set of calculators. Ask it about a post, a stock or your coming week. It judges the
idea against your whole portfolio, sizes it, and logs the call so it can be graded later against
what happened.

It runs on your own machine, with your own AI subscription, broker and data keys; the repository
ships none of them. The desk never trades on its own, and nothing it says is investment advice.

## What you need

- Linux or macOS. Native Windows isn't supported; WSL2 works.
- Git, [Bun](https://bun.sh/) 1.3.9 or later, Bash, `timeout` and `flock`.
- A signed-in Claude Code or Codex CLI. Your subscription runs the agent. The desk and its
  setup are meant for a frontier model, such as Claude Opus or Codex with Astra; a smaller model
  may skip steps or judge badly. Background jobs use your CLI's default model unless you name
  another, and the watched-voices job always runs on Claude Sonnet.
- A price source: a read-only connection to Interactive Brokers (IBKR) TWS or Gateway, or a
  [MarketData.app](https://www.marketdata.app/) key. Without one, most price, chart and option
  answers stay empty.
- For your own holdings: an IBKR account. It is the only broker built in; another broker needs
  an adapter.
- For SEC filings: a contact address on a domain you own. The SEC asks automated clients to
  identify themselves, and the desk refuses common personal addresses such as Gmail or iCloud
  in that header.

The demo needs only Git and Bun.

## Set it up with your agent

Open Claude Code or Codex in an empty folder, or in a checkout of this repository, and paste:

```text
Set up Portfolio Desk for me. If this folder is not a checkout of it yet, clone
https://github.com/lamosty/portfolio-desk.git into portfolio-desk first. Then follow docs/agent-setup.md in the
checkout step by step. Ask me before anything costs money or installs a schedule.
```

In Claude Code inside a checkout, `/setup` starts the same thing. The agent then:

1. Checks your system and tools, installs the desk and shows you the demo.
2. Talks the setup through with you, a few questions at a time, with "skip" and "not sure"
   always allowed. It asks what you want to use the desk for. Then it asks which data to
   connect and how, saying what each source gives, what it costs and what stays empty without
   it. Then it asks whether you want company filings from the SEC, which needs a contact
   address on your own domain. Last, it asks about you in your own words: your currency, where
   you pay tax, what the money is for, how far it could fall before you would sell, and what you
   hold elsewhere.
3. Reads your choices back with what each costs and what you still have to do yourself, and
   writes nothing before your yes.
4. Creates the private data folder `~/.oml-desk`, tells you which lines of its `.env` file to
   fill in with your own editor, writes your settings and a first `owner.md`, registers the desk
   with your agent and checks that it starts. It never asks for a key in the chat, and checks
   only that each line is filled in.
5. Ends with what works, what is still missing and what fills each gap.

If setup stops halfway, start it again: the agent picks up from what already exists, without
asking again or overwriting your files.

It asks before anything that costs money, such as paid data or a test job on your subscription,
and it installs no schedule unless you say yes. It uses the broker connection only to read, and
it never places an order. [The agent's guide](docs/agent-setup.md) is what it follows. To type
the commands yourself, follow [Setup](docs/setup.md).

### Prompts for later

Start Claude Code or Codex in your checkout and paste one of these, filling in the part in angle
brackets.

```text
Update Portfolio Desk to the newest version, following "Update to a newer version"
in docs/agent-setup.md.
```

```text
This doesn't work in Portfolio Desk: <what you did and what you saw>. Find out why,
following "Find out why something doesn't work" in docs/agent-setup.md.
```

```text
Connect my <IBKR account, MarketData key, Flex statements, FRED key, SEC contact or X> to
Portfolio Desk, following "Connect a broker or data key" in docs/agent-setup.md.
```

```text
Put the Portfolio Desk <job, for example premarket> job on a schedule, following
"Put a job on a schedule" in docs/agent-setup.md. Tell me what it costs before you
install anything.
```

## Try the demo

The demo makes up a whole desk in a new temporary folder (an account with four made-up companies,
logged ideas and notes, almost two years of daily prices, macro series and option chains) and
serves it on a local web page. Once the packages are installed it uses no keys, no broker and no
network. The setup prompt shows it first; to see only the demo, paste:

```text
Clone https://github.com/lamosty/portfolio-desk.git into portfolio-desk, install it and show me its demo, following
steps 1 to 3 of docs/agent-setup.md.
```

Every page and API response says the data is synthetic, including familiar symbols such as SPY.
The server listens on your own machine only. Each run leaves its generated folder (about 5 MB)
in the system temp directory. [Setup](docs/setup.md#try-the-demo) has the commands to run it
yourself.

## What it does

You start a session in the checkout and ask in plain words, or use one of the shortcuts:

```sh
cd portfolio-desk && claude                  # or: codex
> /check <paste a post, a link or a screenshot>   # should I buy this?
> /morning                                        # the daily read
> /week                                           # a plan for the coming week
```

Ask about a stock or a post, and the desk starts from what you already hold. A buy is judged by
what it does to the whole portfolio: how concentrated you get, how much more the portfolio would
swing with the market, with tech stocks and with bitcoin, and whether the money would do better
elsewhere, including in something you already own.

When it proposes a size, it reads the stock's option prices. They give the market's odds of the
price ending above the target, or below the point where you would sell, by a given date, and the
answer says what each case would do to your portfolio. If an argument rests on a chart pattern,
such as a breakout to a new high, the desk tests that pattern on your stored price history and
says how many past cases the result rests on.

Every call is logged with where the idea came from and which model made it, and the scoreboard
grades it later against your benchmark. The desk also remembers what you told it: your goals and
limits, your standing plans, earlier notes and its own current view come back at the start of
each session.

This is the kind of answer it gives, about a company we made up:

> **You:** Kestrel Pumps fell 9% today. Should I buy?
>
> **Desk:** Next few weeks, into its results on the 12th. Kestrel fell with the other pump
> makers, on no news of its own. Over those weeks your portfolio gains about 3% if the market
> rises 4%, and loses about 6% if the market falls 8% and bitcoin 15%; your tech funds drive most
> of that, and Kestrel would offset a little. It could bounce before the results (the desk's own
> odds, 40%), drift until then (35%), or fall below 40 if the results confirm the slowdown (25%;
> option prices say 30%). Lean: wait for the results. If orders hold up, buy 1.5% of your
> portfolio, about 12 shares.

It covers long-term investing, active trading, options, crypto, cash, allocation and tax on
gains. It reads one IBKR account, the one you configure or else the first, so it doesn't see
everything you own. The judgment rules are in [AGENTS.md](AGENTS.md), the brief every agent
reads; the code supplies the data, the calculations and the memory.

The core desk runs on its own: the MCP server and its tools, the scheduled research jobs, the
local dashboard and the demo. A few extra parts, including most watch notices and the answers to
your Telegram messages, need Coplora, the author's board for AI agents, which isn't public yet.
They are listed under [What needs Coplora](#what-needs-coplora).

## How it works

The desk is a plain stdio MCP server written in TypeScript and run by Bun
([src/server.ts](src/server.ts)). The `/check`, `/morning` and `/week` shortcuts are Claude Code
commands; in other clients, ask in plain words.

| Area | Tools |
|---|---|
| Session start and memory | `whats_new`, `read_notes`, `write_note`, `log_idea`, `scoreboard` |
| Your account | `account` (read-only broker connection, or broker statements) |
| The market | `market`, `macro`, `sectors`, `theme_strength`, `scan`, `whole_field_ranking`, `quality_screen` |
| One company | `symbol`, `quotes`, `chart`, `earnings`, `confirm_earnings`, `news`, `insiders` (also reads filings) |
| Options and odds | `option_chain`, `options_calc`, `bet_card` |
| Base rates | `event_study` |
| Watching prices | `price_watch` |
| Feeds | `read_x_feed`, `read_x_image` |

Background jobs are prompts in [jobs/](jobs/) that `scripts/run-job.sh` runs headless on a
schedule you choose: a morning read, pre-market and post-close checks, deeper research, a weekly
plan and a news watch. The dashboard shows the same saved data on read-only, cached pages. Its
optional writes and paid refreshes are separate; [the site](docs/site.md) describes them.

Most desk state lives in a private data directory outside the repository, `~/.oml-desk` by
default: your `owner.md`, account readings, notes, logged ideas, price history and caches. The
research archive is kept apart, under `~/.local/share/oml-desk-proof/archive`, unless you set
`archiveDir: "archive"` in the private config to keep it in the data directory. Some dated study
scripts also write under `~/.local/share/oml-desk-proof/`, for example
`scripts/chart-pattern-study.ts`. `DESK_DATA_DIR` doesn't move
those, so check where a study writes before you run it.

The repository holds no private account data and no usable market history. NOTICE lists the
few small recorded public-data fixtures the tests use.

### Brokers and data sources

- **Broker:** a read-only connection to IBKR's TWS or Gateway, plus IBKR Flex statements for
  history. Without IBKR the research tools still work, but `account` has nothing to read. A new
  broker needs an adapter that supplies the same account readings; start from
  [src/data/ibkr.ts](src/data/ibkr.ts) and [src/data/flex.ts](src/data/flex.ts).
- **Prices and options:** IBKR, [MarketData.app](https://www.marketdata.app/) with your own key,
  and free public sources. Paid data has a daily allowance you set; the public default is zero.
  With a MarketData key, the price collector can spend up to 2,000 more credits a day refilling
  history whenever IBKR is off or unreachable; `marketdata.reserveFloor` caps that, as step 2 of
  [setup](docs/setup.md#step-by-step) explains.
- **Everything else:** the readers in [src/data/](src/data/). The full list is under
  [Sources and their terms](#sources-and-their-terms).

### Crypto coverage

"Live" means read from the provider when asked, with at most a few minutes of cache; "saved" means
a job stores it in the data directory and tools read the stored copy.

| What | Kind | From |
|---|---|---|
| Bitcoin and ether spot price, with 1, 7 and 30-day changes | Live | Coinbase |
| Bitcoin and ether perpetual funding and dated futures basis | Live | Deribit |
| Bitcoin implied volatility (DVOL) | Live | Deribit |
| Bitcoin daily closes | Saved | Coin Metrics Community |
| Bitcoin exchange inflows and outflows | Saved, daily | Coin Metrics Community |
| Bitcoin supply by holder group | Saved, daily | BGeometrics |
| US-versus-offshore bitcoin price premium | Saved, hourly history | Coinbase and OKX |
| Leverage: funding, open interest and futures positioning | Saved | OKX, Deribit, CFTC |
| Crypto Fear & Greed | Saved | Alternative.me |
| Bitcoin stress (sharp falls, volatility) | Watch, checked on a schedule | Hyperliquid and saved prices |
| Stablecoin depegs (USDT, USDC) | Watch, ten-minute samples | Coinbase, Kraken, Bitstamp |
| Large-holder moves (court-seized and labelled exchange wallets, company filings) | Watch, saved address book | Bitcoin blocks, SEC filings, OKX proof of reserves |
| Old coins and coins with exposed keys moving | Watch | mempool.space, Blockstream, blockchain.info, optional Project Eleven |
| Key-recovery and quantum news | Watch | Forums, papers and code feeds in the news table |
| US spot bitcoin fund holdings (iShares IBIT, Fidelity FBTC) | Saved, quarterly | SEC filings |
| US spot bitcoin fund daily flows | Saved, from your own file | See [Sources and their terms](#sources-and-their-terms) |

Watches send notices; they don't feed the `market` tool. The first `market` call can take about
a minute.

## Checkout hooks

Claude Code loads `.claude/settings.json`, whose Stop hook runs `bun scripts/desk-gates.ts` after
a response. With Coplora configured it reads the local session transcript, checks the desk's
reply rules, and can query Coplora to tell whether the prompt came from a person or an agent. It
can ask Claude to revise a response, at most twice per prompt, and writes private gate state and
misses under the desk data folder. Without the Coplora URL, adapter entry and key-file settings,
the Stop hook does nothing. It runs only inside the checkout; nothing is installed as a service.

## What needs Coplora

Coplora, the author's board for AI agents, isn't public yet. These parts are written for it: they
start agent sessions there or write into a conversation on it:

- the weekly Angles run and the checks before results
- the mistake exam
- delivery of the health sweep's findings (the sweep itself is a local check)
- the Telegram listener's answers to what you write, and the dashboard's Ask, which uses the same
  listener
- the checks the black-swan watch starts, and the sweep of pasted posts
- notices from the voices and first-mover watches, and from every other watch not named below

With no board conversation configured, five watches can send to your own Telegram chat, without an
Open button: price levels, events, macro, forced flow and the VIX curve, which also needs Yahoo
switched on. [Set up your private chat](docs/telegram.md) before you enable them. A price level
marked `phone: false` is not sent there. A delivery can fail even when the job succeeds, so check
the alert's saved result; [the delivery rules](docs/book.md) say more. Price alarms you agreed
through `price_watch` take another route: they are sent only while the Telegram listener is running.

## What leaves this machine

The project runs no server of its own and collects nothing about you. But the desk talks to other
companies' services, and some of them see private data.

**Services that can see your portfolio or your words**

| Where | What it sees | When |
|---|---|---|
| The AI provider behind your agent: Anthropic for Claude Code, OpenAI for Codex, or the provider you choose for OpenCode (Z.ai for its GLM models) | Everything the agent reads: your prompts, `owner.md`, holdings, notes and tool results. Claude Code and Codex also send text they add themselves: the project folder's path, which usually contains your user name, and with Claude Code your account's email address, your Git user name and the titles of the latest commits. Codex also sends your own global instructions (`~/.codex/AGENTS.md`) and the names, descriptions and folder paths of your skills (`~/.codex/skills` and `~/.agents/skills`), in background jobs too. Background jobs with Claude Code don't send your global `CLAUDE.md`. The model comparison and the mistake exam leave those Codex texts out | Every session and every background job |
| Interactive Brokers | Your account, through your own TWS or Gateway login and Flex token | When IBKR is configured |
| Telegram (`api.telegram.org`) | Every notice, alarm and read the desk sends you, and everything you write to the bot | Only with a bot token set |
| xAI, through your own `grok` CLI | Every regular read: the tickers you hold, and the X accounts you follow, have on trial or read as contrarian. The morning and after-close reads add your holdings' official company accounts. The morning sweep: your US holdings' symbols and names. The after-close read: the holdings reporting that evening and the date. Mover checks: names, tickers, price moves, times and official company accounts, and they can say which ones you hold. None of these fields holds a weight or an amount. The account discovery and the case-against read send the desk's standing view as written in its view store (the risk line and the fact line, with their date). That is free text: it can name holdings and warning signs, and it can include weights or amounts if they were written there. They also send followed, trial, candidate and excluded handles with sample post links | Only when Grok reads are enabled |
| Your voice transcriber | Voice notes you send to the Telegram bot | Only if you configure one; it may be a local program |
| Coplora | What you and the desk write into its conversations | Only when a board is configured |

**Services that see which data you ask for**

Every request shows the provider your IP address and what was asked, so a quote provider can infer
which symbols interest you. No account value or position size goes into these requests. Where you
set a contact for the SEC (`SEC_USER_AGENT`), the SEC receives it.

`scripts/outside-addresses.ts` checks that every address the code contacts is named in this
section.

| Group | Addresses |
|---|---|
| Prices and options | `api.marketdata.app`, `query1.finance.yahoo.com`, `ndcdyn.interactivebrokers.com` |
| Macro data | `api.stlouisfed.org`, `fred.stlouisfed.org`, `markets.newyorkfed.org`, `data-api.ecb.europa.eu`, `api.statistiken.bundesbank.de`, `www.bankofengland.co.uk`, `www.mof.go.jp` |
| Filings and regulators | `www.sec.gov`, `data.sec.gov`, `efts.sec.gov`, `api.finra.org`, `publicreporting.cftc.gov`, `pddata.dtcc.com` |
| Fund holdings | `www.globalxetfs.com`, `assets.globalxetfs.com`, `www.ssga.com` |
| Crypto markets | `api.exchange.coinbase.com`, `api.kraken.com`, `www.bitstamp.net`, `www.okx.com`, `www.deribit.com`, `api.hyperliquid.xyz`, `api.alternative.me` |
| Blockchain data | `community-api.coinmetrics.io`, `api.bitcoin-data.com`, `mempool.space`, `blockstream.info`, `blockchain.info`, `bitcoin-risq-list.projecteleven.com`, `raw.githubusercontent.com`, `cdn.ca9.uscourts.gov` |
| News and public posts | `bitcoincore.org`, the headline and search feeds you set in `keyNews`, `www.globenewswire.com`, `api.gdeltproject.org`, `eprint.iacr.org`, `rss.arxiv.org`, `words.filippo.io`, `delvingbitcoin.org`, `gnusha.org`, `bitcointalk.org`, `a.4cdn.org`, `www.youtube.com` |
| X | `api.x.com`, `pbs.twimg.com` (with your own X API token), `console.x.com` (credit prices) |
| Outage and market status | `health.aws.amazon.com`, `azure.status.microsoft`, `status.cloud.google.com`, `www.cloudflarestatus.com`, `status.coinbase.com`, `status.kraken.com`, `www.nasdaqtrader.com`, `www.jpx.co.jp`, `www.cisa.gov` |
| Hiring and code review | `boards-api.greenhouse.io`, `api.lever.co`, `api.ashbyhq.com`, `issues.chromium.org` |
| AI engines | `api.z.ai` (the Z.ai provider and its web search and reader for OpenCode jobs) |

**Programs and addresses you set**

- Claude Code, Codex, OpenCode: the AI engine CLIs that jobs, evaluations and the exam start;
  each talks to its own provider.
- Grok CLI: the optional local `grok` program for X reads and usage checks.
- IBKR TWS/Gateway: the broker socket, `127.0.0.1:4001` by default; it can point to another host.
- `coplora.url` in `desk.config.json`: the optional Coplora agent board.
- `resultsIr` in `desk.config.json`: reviewed investor-relations listings and feeds.
- `newsletters.json`: private newsletter feed addresses.
- `builders/config.json`: the builders' collector's public-record and blog addresses.
- `first-mover-watch/list.json`: Gerrit code-review hosts.
- `black-swan/config.json`: extra watch sources you add.

Most of these belong to one tool or one watch and are contacted only when you use it. The agent's
own web search and page reading go through your AI client and can reach any site.

## Sources and their terms

You connect to every source yourself, under your own agreement with it. The repository ships the
code that reads a source, plus small recorded public-data fixtures identified in NOTICE.
The MIT licence covers the code; third-party material retains its own terms. "None found"
means we looked for terms covering the feed and did not find any. The notes are short readings to
help you decide, not legal advice; terms change, so read them before you turn a source on.

Grok X search, Yahoo Finance, Global X, Project Eleven and DTCC are off by default.
Enable each only under your own terms with that provider, using the
[private source settings](docs/setup.md#configuration-and-data-sources).

**Broker, prices and options**

| Source | Used for | Terms | Note |
|---|---|---|---|
| Interactive Brokers TWS, Gateway and Flex | Account, quotes, options, history | [API licence](https://interactivebrokers.github.io/), [use of market data](https://www.interactivebrokers.com/support/faq/content/may-use-market-data-accessed-1698661862) | Needs your own account and data subscriptions |
| MarketData.app | Quotes, options, earnings, history | [Terms](https://www.marketdata.app/terms/) | Your key only; no redistribution |
| Yahoo Finance charts | Fallback daily and intraday prices; no substitute for IBKR or MarketData | [Terms](https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html) | Off by default. Automated access needs Yahoo's permission. `yahoo` enables fallback prices, alarms, the VIX curve and site quotes where available |

**Macro data**

| Source | Used for | Terms | Note |
|---|---|---|---|
| FRED, St. Louis Fed | US macro series, sentiment gauges and stress signals | [API terms](https://fred.stlouisfed.org/docs/api/terms_of_use.html), [legal terms](https://fred.stlouisfed.org/legal/) | By entering your own API key, you accept [FRED’s terms](https://fred.stlouisfed.org/legal/). Use is personal and non-commercial. Copyrighted series may require separate permission. The desk keeps no saved cache of FRED responses, but reports, saved tool replies and notices can contain FRED figures and dates. This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis. |
| Federal Reserve Board | Fed meeting calendar | [Disclaimer](https://www.federalreserve.gov/disclaimer.htm) | Cited only: the meeting dates are built into the code, nothing is fetched |
| New York Fed | Funding rates | [Terms](https://www.newyorkfed.org/privacy/termsofuse) | Allows automated access and storage |
| European Central Bank | Euro-area series | [Disclaimer](https://www.ecb.europa.eu/services/using-our-site/disclaimer/html/index.en.html) | Free use with the ECB named as source |
| Deutsche Bundesbank | German yields | [User information](https://www.bundesbank.de/en/homepage/user-information) | |
| Bank of England | UK yields and rates | [Legal](https://www.bankofengland.co.uk/legal) | Database under the UK Open Government Licence, with exceptions |
| Japan Ministry of Finance | Japanese yields | [Notice](https://www.mof.go.jp/english/about_mof/notice/index.html) | |

**Filings, regulators and fund holdings**

| Source | Used for | Terms | Note |
|---|---|---|---|
| SEC EDGAR | Filings, company facts, insider trades | [Developer resources](https://www.sec.gov/about/developer-resources), [access rules](https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data) | Identify yourself and respect the rate limit |
| FINRA API | Short interest | [Terms](https://www.finra.org/terms-of-use), [API documentation](https://developer.finra.org/docs) | Non-commercial use |
| CFTC | Futures positioning | [Web policy](https://www.cftc.gov/WebPolicy/index.htm) | US government data |
| DTCC | Public credit-swap trades | [Terms](https://www.dtcc.com/terms) | Off by default. Configure `creditSwaps.names` only if permitted. Both sites refused automated requests on 2026-12-20 |
| Global X | Theme fund holdings | [Privacy policy](https://www.globalxetfs.com/privacy-policy) | Off by default (`global-x`). Not cleared. We found no US terms of use and the site refused automated requests on 2026-12-20. See [the review](docs/news-sources.md#terms-review-2026-12-20) |
| State Street | Sector fund holdings | [Terms](https://www.ssga.com/us/en/footer/terms-and-conditions) | |

**Crypto**

| Source | Used for | Terms | Note |
|---|---|---|---|
| Coinbase Exchange | Prices, premium | [Market data terms](https://www.coinbase.com/legal/market_data) | Personal or research use; no redistribution |
| OKX | Prices, funding, open interest | [API agreement](https://www.okx.com/help/okx-api-agreement), section 9.4 | Personal, non-commercial use; no redistribution |
| OKX proof of reserves | Labelled exchange wallets | [MIT licence](https://github.com/okx/proof-of-reserves/blob/main/LICENSE) | |
| Deribit | Funding, options | [Terms](https://www.deribit.com/kb/terms-and-conditions) | |
| Kraken | Euro and stablecoin prices | [Legal](https://www.kraken.com/legal) | Says nothing about market data read without an account |
| Bitstamp | Stablecoin order book | [Terms](https://www.bitstamp.net/terms-of-use/) | |
| Hyperliquid | Perpetual prices | [Terms](https://app.hyperliquid.xyz/terms) | |
| Coin Metrics Community | Daily bitcoin closes, exchange flows | [Community data](https://docs.coinmetrics.io/packages/coin-metrics-community-data) | Creative Commons, non-commercial |
| BGeometrics (`bitcoin-data.com`) | Bitcoin holder groups | [Terms](https://bgeometrics.com/terms) | Free tier is limited; name the source; no redistribution |
| Alternative.me | Crypto Fear & Greed | [API rules](https://alternative.me/crypto/fear-and-greed-index/#api) | Reuse with attribution beside the figure |
| mempool.space | Bitcoin transactions | [Terms](https://mempool.space/terms-of-service) | |
| Blockstream | Bitcoin transactions | [Terms](https://blockstream.com/terms/) | |
| Blockchain.com | Bitcoin address balances | [API terms](https://www.blockchain.com/legal/api-terms) | |
| Project Eleven | Bitcoin addresses with exposed keys | None found | Off by default (`project-eleven`). Not cleared. We found no licence for the list on 2026-12-20. Apache 2.0 covers the [query](https://github.com/p-11/bitcoin-risq-list-query) only |

**Daily bitcoin fund flows** are not downloaded. No issuer passed the review of automated access
and stored reuse, so no automatic issuer downloader is included. Daily estimates for the US spot
bitcoin funds use issuer shares outstanding and the matching net asset value from a local JSON file
you supply:

```sh
DESK_DATA_DIR=/path/to/data bun scripts/import-btc-issuer-flows.ts --file /path/to/observations.json
```

Each observation keeps its source, the issuer's dates and its split factor. Missing cells and
sessions stay unavailable; the market line states fund coverage and never combines issuer
estimates with historical Farside posts. [Bitcoin fund flows](docs/btc-fund-flows.md) gives the
format, and [the source review](docs/jobs.md#daily-bitcoin-fund-source-review) the terms review.
Quarterly SEC reports remain separate.

**News, public posts and status pages**

| Source | Used for | Terms | Note |
|---|---|---|---|
| X API | Posts from accounts you choose | [Developer agreement](https://docs.x.com/developer-terms/agreement) | Your own paid token |
| Grok CLI (xAI) | Reading X through your own subscription | [Terms](https://x.ai/legal/terms-of-service) | Off by default. With `grokX.enabled` set to `true`, xAI searches X under your Grok login and subscription |
| Telegram Bot API | Notices and replies | [Bot terms](https://telegram.org/tos/bot-developers) | |
| FinancialJuice | Headline feed for the key-news watch | [Terms of service](https://www.financialjuice.com/tos.aspx) | Not included: their terms forbid automated reading (read 2026-12-20). The key-news watch reads only a headline feed you set yourself in `keyNews` |
| Google News | Headline search for the key-news watch | [Terms](https://policies.google.com/terms), [robots](https://news.google.com/robots.txt) | Not included: their terms forbid automated reading (read 2026-12-20). The key-news watch reads only a search feed you set yourself in `keyNews` |
| GlobeNewswire | Company releases | [Feeds](https://www.globenewswire.com/rss/list) | |
| GDELT | World news index | [About](https://www.gdeltproject.org/about.html) | Cite the project |
| YouTube | Channels you choose | [Terms](https://www.youtube.com/t/terms) | Channel feed titles and descriptions only. Automated access is restricted. The desk does not fetch captions. |
| Netflix Top 10 | Weekly viewing figures for an event watch you add | [Terms](https://help.netflix.com/legal/termsofuse), [robots](https://www.netflix.com/robots.txt) | Not included: their terms forbid automated reading (read 2026-12-20) |
| 4chan | Public threads | [API rules](https://github.com/4chan/4chan-API) | |
| Bitcointalk | Public threads | [Privacy policy](https://bitcointalk.org/privacy.php) | |
| arXiv | Paper feeds | [Licences](https://info.arxiv.org/help/license/index.html) | Each paper has its own |
| Nasdaq Trader | Halts, system status | [Copyright and disclaimer](https://www.nasdaqtrader.com/Trader.aspx?id=CopyDisclaimMain) | |
| Japan Exchange Group | Market notices | [Disclaimer](https://www.jpx.co.jp/english/quick-disclaimer/index.html) | |
| Bitcoin Core, IACR ePrint, Filippo Valsorda's blog, Delving Bitcoin, the bitcoin-dev archive, CISA, the cloud and exchange status pages, the job boards | Public feeds | None checked | |

Some sources were considered and are switched off in the code, because their terms forbid
automated collection or we could not establish permission: the iShares, Fidelity, Grayscale and
21Shares bitcoin fund pages, the Roundhill, Invesco and REX theme fund holdings, AAII, Cboe, ProShares, FINRA margin statistics and CNN. Binance is not
used either. [Jobs](docs/jobs.md) and [sentiment inputs](docs/sentiment.md) give the reasons.

## Project layout

| Path | What is there |
|---|---|
| [src/](src/) | The MCP server and tools ([server.ts](src/server.ts), [tools.ts](src/tools.ts)), data readers in `data/`, calculators in `calc/`, and the dashboard server in `web/` |
| [web/](web/) | The dashboard's cached pages, optional writes and [API notes](web/API.md) |
| [jobs/](jobs/) | Prompts for background jobs, the Telegram reply brief, and the Angles personas in `personas/` |
| [eval/](eval/) | Frozen evaluation cases and a fictional owner for comparing models on the same evidence |
| [scripts/](scripts/) | Command-line tools: price and statement collection, the job runner, demo data, watchers, Telegram and X feed, snapshot publishing |
| [docs/](docs/) | Detailed documentation, listed below |
| [config/](config/) | Public theme-to-fund mappings and synthetic examples |
| [ops/](ops/) | Job runner helpers and example systemd units that nothing installs |
| [examples/](examples/) | A 1Password template with placeholder references |
| [test/](test/) | Bun tests |
| [.claude/commands/](.claude/commands/) | The `/check`, `/morning`, `/week` and `/setup` commands |

## Documentation

- [Agent setup](docs/agent-setup.md): the guide an AI agent follows to install the desk for you.
- [Setup](docs/setup.md): installation, configuration, credentials, data sources and other MCP clients.
- [Market and account data](docs/data.md): account readings, resting orders, Flex statements, quotes, option calculations, bet cards and filings.
- [Daily price history](docs/price-history.md): collecting, storing and repairing end-of-day prices; importing an older installation.
- [Owner context and research memory](docs/memory.md): `owner.md`, the `whats_new` handoff, standing plans and the research archive.
- [The Book](docs/book.md): the standing house view and the level alarms and event watches its pages arm.
- [Agreed price watch](docs/price-watch.md), [alarm delivery](docs/alarm-delivery.md) and [delivered-alarm reading](docs/alarm-read.md).
- [Research tools](docs/research-tools.md): insider purchase history, theme memberships, the whole-field ranking, the quality screen and event studies.
- [Theme strength](docs/theme-strength.md), [whole-field ranking method](docs/whole-field-ranking.md), [breadth regimes](docs/event-study-regimes.md) and [relative returns](docs/event-study-relative.md).
- [Saved Favorites](docs/watchlist.md), [news sources](docs/news-sources.md) and [watched voices](docs/voices.md).
- [Jobs, Angles and the daily page](docs/jobs.md) and [evaluation](docs/evaluation.md).
- [Telegram](docs/telegram.md), [X feed](docs/x-feed.md) and [board allowance routing](docs/astra-fallback-board.md).
- [Web site and login](docs/site.md), [site data](docs/site-data.md), [recording the desk](docs/recording.md) (a partial mask for private recordings; published captures use the demo), [paper orders](docs/paper-orders.md) and [publishing snapshots](docs/publishing.md).
- [The standing ladder](docs/ladder.md), [checks before results](docs/results-prep.md), [sentiment inputs](docs/sentiment.md) and [the weekly bitcoin band rule](docs/btc-band-rule.md).
- [Black-swan watch](docs/black-swan.md), [builders' read collectors](docs/builders.md) and [the mistake exam](docs/exam.md).

## Develop

`bun run test [files]` runs the tests in `test/` (for example
`bun run test test/outside-addresses.test.ts`), and `bun run typecheck` checks types. The server
is `src/server.ts`. After you change a tool, start a new session to see it, and do build work in
a different session from the one you ask about markets.

Everything tracked is public. Keep owner information, installation specifics, private settings and
conversation details in the data directory or your agent board, never in the repository.
[Publishing snapshots](docs/publishing.md) covers the leak check and how a reviewed commit is
exported without its private history.

Sending explicitly agreed orders to an IBKR paper account is a separate command-line tool, never
an MCP capability, and it is disabled by default. See [paper orders](docs/paper-orders.md). The
analyst's tools keep their read-only broker path.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

The code is under the MIT License in [LICENSE](LICENSE). The bundled Geist fonts (SIL Open Font
License 1.1) and the SEC filing samples used as test inputs keep their own terms;
[NOTICE](NOTICE) lists them.
