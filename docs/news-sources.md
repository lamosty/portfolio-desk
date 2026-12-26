# Primary-source news feeds

Reviewed 2026-10-01. The tool reads published feed metadata only, keeps the publisher's
headline and links, and neither republishes release bodies nor produces summaries or sentiment.
No subscriptions, credentials or paid news API are introduced. Feed access is not a license to
reuse full articles. These decisions cover these endpoints, not arbitrary scraping of their sites.

| Source | Reviewed terms / automated-use evidence | Decision |
|---|---|---|
| SEC EDGAR current company Atom feed | [Developer resources](https://www.sec.gov/about/developer-resources) explicitly offers company/latest-filing RSS and automated data access. Declared user agent; maximum 10 requests/second across machines. | Enabled through the existing shared 150ms pacing. Newest 100 issuer filings, five-minute cache; permanent Form 4 submission cache. |
| GlobeNewswire issuer keyword RSS | [Official RSS/Atom directory](https://www.globenewswire.com/rss/list) offers feeds for readers; [media/newsfeed page](https://www.globenewswire.com/Home/About/Media-Relations) describes syndication. [robots.txt](https://www.globenewswire.com/robots.txt) does not disallow `/RssFeed/`; JSON/widget and several other paths are excluded. No additional RSS-specific restrictive terms were linked on the reviewed feed directory. | Enabled only for the published RSS endpoint `/RssFeed/keyword/<issuer>/feedTitle/news`. Newest 20 entries; shared host pacing and a 60-minute cache, including failed reads. Contributor must match the SEC issuer identity; third-party/law-firm keyword hits are excluded. Subscription/full-text redistribution services are not used. |
| PR Newswire | [Terms, General Rules of Conduct](https://www.prnewswire.com/terms-of-use/) prohibit automated retrieval/data mining; RSS listing supplies no overriding permission for this use. | Excluded. |
| Business Wire | [Terms A](https://www.businesswire.com/legal/terms-of-use) allow RSS retrieval but restrict aggregation/storage for other purposes. [Feed information](https://www.businesswire.com/help/feed-options) describes headline integration, while [feed-host robots](https://feed.businesswire.com/robots.txt) disallow `/rss/` for the general user agent. | Excluded from this automated reader; no impersonation of the specifically allowed agents. |
| NVIDIA newsroom | [Terms 3.2](https://www.nvidia.com/en-us/about-nvidia/terms-of-service/) restrict automatic access/extraction; RSS-specific override was not established. | Direct feed excluded; issuer releases distributed on the enabled wire remain independent coverage. |
| Starbucks IR | [Terms, Acceptable Use](https://www.starbucks.com/terms/starbucks-terms-of-use/) prohibit automated readers; no feed-specific override established. | Excluded despite a reachable RSS feed. |
| IBM newsroom | [Terms](https://www.ibm.com/legal/terms) condition crawling on robots and restrict reuse; no RSS-specific override was established. | Direct feed excluded. |

Company IR coverage is deliberately a small reviewed list, not an inferred universal service.
`news` also reads the RSS feeds an installation lists under `resultsIr` (below); an HTML listing there
is read only by the results watch. The forced-flow watch reads the same feeds' headlines for
company-made share events. Funds and bitcoin publish no releases and are not listed as unreviewed.
Non-SEC feeds use the honest desk identity through the shared host gate, without impersonating browsers or allowed bots.
Unreviewed symbols are named in `coverage` for agent web research. Add an issuer only after
checking its actual official feed and terms. Keyword feeds do not search news about a company;
only that issuer's own releases are retained. SEC reports and releases are separate documents;
no inferred event clustering is performed.

## Terms review 2026-12-20

This review covers current and retired sources. The desk no longer fetches FinancialJuice,
Google News or Netflix Top 10. We checked automated access and local storage on December 20, 2026. The quotes are exact parts of the linked pages, not the whole
agreement. Requests used a generic client name; refusals were respected and not retried around.
**Not allowed** means a relevant restriction applies. **Not cleared** means no permission could be
established. A robots allowance or a public download button is not a reuse licence.

| Source and where the code reads it | Route | Terms and evidence | Verdict |
|---|---|---|---|
| FinancialJuice, formerly the key-news watch's headline feed | Public RSS | [Terms of service](https://www.financialjuice.com/tos.aspx): the licence is “for your own personal use. This license does not include any collection, aggregation, copying, duplication, display or derivative use of the Service nor any use of data mining, robots, spiders, or similar data gathering and extraction tools for any purpose unless expressly permitted by FinancialJuice in writing.” The site has no robots file (404) and no feed-specific terms. | **Not allowed.** Not included in the code. |
| Google News search, formerly the key-news watch's search feed and a disabled black-swan broad-news source | RSS search | [Google Terms of Service](https://policies.google.com/terms) forbid “using automated means to access content from any of our services in violation of the machine-readable instructions on our web pages (for example, robots.txt files that disallow crawling, training, or other activities)”. [news.google.com/robots.txt](https://news.google.com/robots.txt) gives every user agent `Disallow: /` and allows only the home, topics, publications, stories and about paths; `/rss/search` is not among them. Google publishes no news search API. | **Not allowed.** Not included in the code. |
| YouTube channels (`src/data/voices.ts`) | Channel feed only | [YouTube terms, Permissions and Restrictions, item 3](https://www.youtube.com/static?template=terms) restrict attempts to “access the Service using any automated means (such as robots, botnets or scrapers)” with limited exceptions, including “YouTube’s prior written permission”. | The desk reads the feed titles and descriptions. The internal player and caption reader are excluded. |
| Netflix Top 10, formerly an event-watch type | The weekly Top 10 data file | The Top 10 pages say nothing about the data file. [Terms of use, 1.8](https://help.netflix.com/legal/termsofuse): “Unless otherwise explicitly authorized, you agree not to: … (iv) use any robot, spider, scraper or other automated means to access the Netflix service; … (vii) use any data mining, data gathering or extraction method”. [Robots](https://www.netflix.com/robots.txt) gives the general user agent `Disallow: /`; `/tudum` is opened only to named crawlers. | **Not allowed.** Not included in the code. |
| Global X theme holdings (`src/data/etf-holdings.ts`, `globalx` issuer) | Fund page and its Download Full CSV request | No US terms of use was found; a search found terms only for the European and Canadian sites. Every request to `www.globalxetfs.com`, the robots file included, answered 429, so the 2026-10-01 reading in [research tools](research-tools.md) could not be renewed. That reading found a [privacy policy](https://www.globalxetfs.com/privacy-policy) that grants no redistribution rights. | **Not cleared.** Off by default. See [private settings](setup.md#configuration-and-data-sources) for `global-x`. |
| Project Eleven's Bitcoin Risq List, the costly-key watch (`src/costly-key-watch.ts`, `RISQ`) | `bitcoin-risq-list.projecteleven.com/api/btc-at-risk/addresses` | The list site and its [FAQ](https://bitcoin-risq-list.projecteleven.com/faqs) carry no terms or licence; `www.projecteleven.com` answered 403. [Robots](https://bitcoin-risq-list.projecteleven.com/robots.txt) has `Allow: /`. The FAQ says the query behind the list is open source: [bitcoin-risq-list-query](https://github.com/p-11/bitcoin-risq-list-query), Apache License 2.0. That licence covers the query, not the published list. | **Not cleared.** Off by default. See [private settings](setup.md#configuration-and-data-sources) for `project-eleven`. |
| FRED, St. Louis Fed (`src/data/fred.ts`) | API with your own key, including funding and volatility checks | By entering your own API key, you accept [FRED’s terms](https://fred.stlouisfed.org/legal/). See also the [API terms](https://fred.stlouisfed.org/docs/api/terms_of_use.html) and the attribution in the README. | Personal, non-commercial use. Check third-party rights for each series. There is no saved cache of responses, but reports, saved tool replies and notices can contain FRED figures and dates. Missing keys and failed reads leave gaps. Older saved copies are ignored. |
| DTCC public dissemination (`src/data/dtcc-cds.ts`) | `pddata.dtcc.com` daily credit files | [DTCC terms](https://www.dtcc.com/terms) answered 429 and `pddata.dtcc.com` answered 503, its robots file included, so neither was read. | **Not cleared.** Off unless `creditSwaps.names` lists issuers. |

## Results watcher issuer fallback

The results watcher checks the issuer-owned listings an installation lists in
`desk.config.json` under `resultsIr` when a name reports today and the SEC release
is not available; with none listed it reads SEC filings only. It makes one metadata
request per name per two-minute poll, only in that name's reporting window:
06:00–09:30 New York for before-open reports, 16:00–20:00 for after-close reports,
09:30–16:00 for during-market reports, and 06:00–20:00 when timing is unknown.
It retains the headline, publication time and issuer release link, then wakes the
lead to read the release. It does not retrieve or redistribute release bodies.

List an issuer only after reading its IR robots file and site terms: no
automated-reader prohibition, a listing that publishes dated release headlines,
and pacing within any stated crawl delay through the shared host gate. Prefer a
published RSS feed; an HTML listing must carry the headlines in `<article>`
elements with a printed EST/EDT date. Each entry names the listing `url` (https),
its `format` (`html` or `rss`) and the `releasePath` every release link must start
with on the same host, for example:

```json
"resultsIr": {
  "FICX": { "url": "https://ir.ficx.example/news-events/press-releases", "format": "html", "releasePath": "/news-events/press-releases/detail/" },
  "FICY": { "url": "https://investor.ficy.example/rss/PressRelease.aspx", "format": "rss", "releasePath": "/news-events/news/press-release-details/" }
}
```

Only a dated results announcement on the issuer's own release path is eligible.
Conference-call announcements, old releases, future times and links to other
hosts cannot trigger a wake. SEC and IR wakes are deduplicated by name and
reporting date. Accepted or uncertain delivery is final; explicit delivery
failures get at most five attempts without another issuer request.

When names are due, the watcher reads the shared SEC/GlobeNewswire cooldowns and
wakes the lead once per source per reporting day with the pause end and affected
names. Newly failed SEC or IR reads do the same immediately. No provider error
text or identifying request header is forwarded. These notices are separate
from release deliveries and do not notify the owner's phone.

### SEC identity and cooldowns

The [SEC access guidance](https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data)
asks for a declared company/contact identity and limits requests to 10 per second
across machines. Configure an approved public role contact through the private
`SEC_USER_AGENT` setting; never use an owner's name, personal address or fictitious
contact. Without a usable contact the desk sends the SEC no request, and the error
names the missing setting.

The shared 150 ms ceiling covers all SEC subdomains and processes. Request start
records retain only time, PID, public host/path and contact presence, never header
values or queries. A refusal pauses requests across the shared gate; subsequent
local cooldown refusals are not additional network requests. Keep SEC and wire
pauses intact: never reset, shorten or bypass them.

`news({symbols?, since?, limit?})` returns `items` with `headline`, `source`, `publishedAt` (UTC),
`publishedET` (New York including EST/EDT), `link`, `symbols`, `symbolMatch`, SEC `form`/`items`,
and optional as-filed Form 4 `purchases`. `alsoSeenAt` preserves duplicate source links/times.
`coverage` gives each source's fetch time, cache status, entry count, undated count and oldest
available time; bounded windows and failures are explicit. Gate refusals retain the source,
refusal and retry times in the configured desk time zone, including cached and same-call skipped feeds.
`sourcePauses` lists each paused source once, with its retry time (`until`, UTC or null when
unknown) and a plain-language note; working sources remain visible in `coverage`.
SEC and issuer IR feed caches still last five minutes. Feeds are snapshots, not archives.
The default baseline uses successful/alert Newswatch run start receipts (including quiet runs);
failed runs do not advance it. Note save times are not observation times and cannot advance the
baseline: releases during a run must remain visible. Without receipts, use the last 24 hours.
Within a call, a directory outage is attempted once. A timeout, blocked/rate-limited response or
server outage stops further uncached reads on that host; other hosts and usable caches remain
available. A single missing feed (404) does not stop its peers. Skipped coverage stays explicit.
Explicit `since` requires a time zone. `limit` only trims after matching and deduplication.
A cached page view never refreshes providers, including free ones.

## Key-recovery forum sources

Reviewed 2026-12-03. Bitcointalk's [robots](https://bitcointalk.org/robots.txt) has no disallowed paths; no automated-reading prohibition was found in its [privacy policy](https://bitcointalk.org/privacy.php), help or registration page. Read only the public Development & Technical Discussion and Bitcoin Discussion listings, sorted by new topic; RSS failed the live check. Listings provide titles and links, without first-post text or creation clocks. Seed the first page quietly and date new topics when observed. Shared host pacing and the existing armed watch's ten-minute spacing apply.

[4chan's FAQ](https://www.4chan.org/faq#feeds) explicitly offers its [read-only JSON API and terms](https://github.com/4chan/4chan-API). Use only that API for /biz/, because [site rule 14](https://www.4chan.org/rules) prohibits website scraping and automated downloading. The shared API host gate permits at most one request per second; saved catalog/thread clocks enforce at least ten seconds between endpoint reads, with If-Modified-Since when Last-Modified is available. Attribute the board and original link. Read selected Bitcoin/key-related threads' new replies only, with bounded snippets; no images, posting or HTML fallback. The per-source rolling-hour theft/quantum count and observed seven-day hourly median are context with no tested edge and never generate a wake. Coverage is limited to the posts actually observed while the watch is armed.

## Big-holder bitcoin watch

Reviewed 2026-12-03. `bun scripts/big-holders.ts` builds the private, atomic 0600 address book from an official Ninth Circuit seizure opinion and OKX's MIT-licensed proof-of-reserves artifact. The court address is a historical seizure source, not a current government custody cluster; OKX's two mainnet sample entries are a historical, incomplete exchange list. Tesla, SpaceX and Strategy have no usable unrestricted wallet source here. Arkham and BitcoinTreasuries forbid collection; no labels from them, including indirect copies, are used. Source quotations and links are in the dated big-holders terms proof.

The existing raw-block reader matches scripts and spent outpoints without extra block downloads. Run `bun scripts/big-holders.ts` separately every five minutes: filings use that cadence, issuer pages at most once a day, and the address book and confirmed-UTXO recheck once a week (`--refresh-book` forces a book refresh). All network work uses the worker's own lock, outside the old-coin alarm lock; only a short local compare-and-save takes the alarm lock. A racing refresh is discarded and retried. Holder source errors, corrupt projections and coverage gaps never hold back the old-coin cursor or its Satoshi-list phone path. The scanner consumes saved filing notices and holder projections only after old-coin alarm delivery. Bootstrap is capped at eight holder addresses and 20,000 tracked outputs; exchange labels at 2,000. Initial coverage starts at the bootstrap tip, with no claim about earlier spending. Six blocks of rollback are retained; a reorg crossing the anchor requires a full check and an explicit coverage gap. Unknown destinations mean “likely a custody change, not a sale”: an inference, not a fact. Follow possible descendants for 30 days and three spends. Input mixing prevents ownership attribution; branching exposure caps must never be added. Company/government moves of at least 1 BTC and subsequent exchange arrivals use only the lead transport and limiter. Funds never wake anyone.

The dedicated SEC scan includes Tesla, SpaceX (CIK 1181412) and Strategy, through `secFetch`. It saves each recent-index 10-Q/10-K holding and every new periodic filing, keeps missing current-period facts unavailable, and sends new digital-assets 8-K mentions only to the lead. It quietly seeds historical 8-Ks; current filings precede a resumable backfill of at most 12 older periodic reports per run. Snapshot lines give form, period and filed date; EDGAR's older archive indexes are not backfilled. The fund selection is IBIT, FBTC, GBTC, BTC and ARKB by the dated 2026-11-27 assets ranking. BlackRock, Fidelity and Grayscale prohibit the proposed automated reading, while 21Shares' occasional-use license does not authorize daily collection. All five issuer flows are therefore named as not covered; missing observations are never zero. The daily collector makes at most one attempt per permitted issuer and needs a reviewed parser before permission is enabled. Holdings changes include fees; inferred creations and five-observation totals are context only, with no tested edge. Gaps, including unconfirmed holiday intervals, remain unavailable.

## Costly-key bitcoin watch

`bun scripts/costly-key-watch.ts` runs separately every five minutes, under its own nonblocking lock and with its own atomic private state. When enabled, Project Eleven's published JSON snapshot shortlists rich candidates (its use is not cleared; see the [terms review](#terms-review-2026-12-20)); optional private extra addresses are also checked. Once a day, Blockstream's Esplora totals (mempool.space on failure) independently verify a confirmed balance above 10,000 BTC and an exposed key, retaining the richest 80. The verified 256-output puzzle funding transaction supplies the 135–160-bit addresses; only positive confirmed balances with confirmed spending history qualify. The saved list survives an incomplete refresh.

Each sweep uses blockchain.info's multi-address balance API, in batches of at most 100. Its `final_balance`, `total_received` and `n_tx` include unconfirmed transactions in the observed live response. Rising sent totals or falling balances trigger recent-transaction reads on mempool.space, then Blockstream on failure; change returned to the watched address is excluded. A failed batch permits a Blockstream-only totals sweep at most once per 30 minutes. All requests retain shared polite pacing and refusal pauses. Daily verification and rare transaction lookups still share those hosts with the old-coin alarm; ordinary sweeps use a third host to reduce that shared load.

A rich address wakes on new spending when its balance is down by more than 25% against 24 hours earlier, when it has been emptied to under 1% of that balance, or when it had not spent for at least 90 days; after a wake, another within 24 hours needs a further 25% fall from the balance at that wake, or the address to be emptied. The outflow line (rolling 24-hour net outflow above 5,000 BTC, or half the starting balance when the address has fallen below 10,000 BTC) only writes one line to the quiet log, `watch-quiet/<UTC day>.jsonl` in the data folder, and needs a further 5,000 BTC before the next. A qualifying puzzle address wakes on any spending transaction. At enrolment, only addresses with pending spends get an initial transaction lookup: those pending spends enter the tally and may wake once; transactions already confirmed before enrolment do not. A 30-minute blind interval wakes once and recovers silently. Wakes batch through this watch's own three-per-hour, ten-minute limiter and reach only the `watchTriage` conversation when one is set, otherwise only the lead conversation. This watch has no Telegram or order path. `--dry-run` reads without saving watch state or sending; `--refresh` forces the daily list check.

## Key-news watch

`bun scripts/key-news-watch.ts` runs separately every five minutes, whether or not a stress episode is armed, under its own nonblocking lock and with its own atomic private state. Out of the box it reads only Bitcoin Core's own feed, described below, and sends no other request. FinancialJuice and Google News are not included, because their terms forbid automated reading (see the [terms review](#terms-review-2026-12-20)). You may add up to two RSS feeds of your own, whose terms you have checked, under `keyNews` in the private `desk.config.json`:

```json
"keyNews": {
  "headlines": { "name": "Example Wire", "url": "https://wire.example/feed.xml", "titlePrefix": "Example Wire: " },
  "search": { "name": "Example Search", "url": "https://search.example/rss?q=secp256k1", "everyMinutes": 10 }
}
```

Addresses must use https and carry no user name or password. The headline feed is asked on every run; `titlePrefix`, when set, is removed from its titles before matching. The search feed is asked once every `everyMinutes` (10 when absent, with a minute's slack, so runs starting a moment late keep that spacing). A narrow search, with the event words in its query, limits unrelated headlines; its headlines fold by the kind of their matched words. Each request is uncached, goes through the shared polite pacing and refusal pauses, and is not retried inside the run; the feeds go out together and any may fail alone. The desk keeps publisher suffixes in RSS titles. It reads the RSS source separately to identify press releases. Each feed keeps its own seen list and its own first fetch, which saves its results as seen and wakes nobody. Lines name the feed as you named it.

A headline matches on its title alone, with any `titlePrefix` removed, when it holds one whole word from each of two lists: a cryptography word (secp256k1, ECDSA, elliptic curve, ECC, RSA, Diffie-Hellman, post-quantum, cryptography, cryptographic, encryption) and an event or actor word (disclosure, disclosures, advisory, break, breaks, breaking, broken, cracked, compromise, compromised, attack, attacks, flaw, flaws, vulnerability, vulnerabilities, discovery, found, then NSA, CISA, NCSC, OpenAI, Anthropic). The first word found in list order names the match: "Elliptic Curve Cryptography" counts as elliptic curve, and an actor names it only when the headline has no event word. RSA, ECC, NSA, CISA and NCSC count only in capitals. Both lists are named constants in `src/key-news-watch.ts`. The first run saves the whole feed as seen and wakes nobody.

A matching headline that shares at least three words, and at least 60% of the shorter title's words, with a story already reported in the last 12 hours is a reworded copy: it only raises that story's count and wakes nobody. A search-feed headline whose matched words are of the same kind as a story's in that window folds the same way. The kinds are elliptic curve (elliptic curve, ECC, ECDSA, secp256k1), cryptography (cryptography, cryptographic, encryption, RSA, Diffie-Hellman), post-quantum, break (break, breaks, breaking, broken, cracked, compromise, compromised), attack, flaw (flaw, flaws, vulnerability, vulnerabilities), disclosure (disclosure, disclosures, advisory), discovery (discovery, found) and each actor alone. Any other matching headline is a new line giving its feed time in the desk's time zone, its source, the headline, its link, the two words that matched and how many minutes after the feed's own time the watch saw it. A feed failing for 30 minutes without a break gives one line per outage, naming that feed, and recovers silently. Lines batch through this watch's own three-per-hour, ten-minute limiter, at most eight lines a message, and reach only the `watchTriage` conversation when one is set, otherwise only the lead conversation. They go as a Coplora report, which may wait up to 30 minutes to batch with others, while urgent lines go at once. The key-recovery watch's papers, forum posts and source outages go the same way. An urgent line, a matching headline that also names an attack's money figure (billion, million, trillion or a figure with a currency), bitcoin's curve (secp256k1, bitcoin's curve), a Bitcoin Core emergency or security release (Bitcoin Core with emergency or security, and release, patch, update, fix, upgrade or fork) or a demonstrated attack (key recovered, private key recovered, forged signature, demonstrated, broken), goes to the same conversation in the same run, under its own subject that no wake limit holds and a header that asks for a verdict at once: the lead conversation hears only of a key recovered, a practical attack cost, a theft or Satoshi's coins moving, and the rest is logged. It is tried again next run if refused, and the first urgent rewording of a story so far sent as an ordinary line goes out once. Three kinds of headline stay ordinary lines: one that denies the attack ("not broken", "hasn't been broken"); a press release (PR Newswire, Business Wire, GlobeNewswire and similar wires) that names no CVE or paper; and one that only reports what somebody says or claims, unless it names a curve, a CVE or a paper, or says a key was recovered or a signature forged. A bare curve word (elliptic curve, ECC, ECDSA) is not urgent: a search that asks for those words names one in nearly every hit. A news headline about a Bitcoin Core release reaches the watch only when it also holds a word from each matching list. This watch has no Telegram or order path. `--dry-run` reads the live feeds without saving state or sending.

Bitcoin Core's own feed (`https://bitcoincore.org/en/rss.xml`) is asked every 10 minutes, with the same minute's slack. Each ask sends the ETag and Last-Modified values of the last full copy, so the site mostly answers "not modified" instead of sending its 600 KB again. Every new item is a line; no word rule applies. An item is one of three kinds:
- A release, when its title reads "Bitcoin Core <version> released".
- An advisory, when its title or the start of its text names a CVE, its address starts with "disclos", or it uses an advisory's words: vulnerability, disclosure, exploit, attacker, malicious, loss of funds, "we have become aware", "a fix is forthcoming" or "considered … severity".
- A post, otherwise.

An advisory goes out at once as an urgent line, with its severity when the text gives one. A release is urgent when its feed text or its notes page (`/en/releases/<version>/`, at most three pages a run) has a line that names a CVE, or a fix (fix or patch) together with security, consensus, signature or vulnerability. Lines that every set of notes carries don't count: the security policy, the mailing list, and the notice that "vulnerabilities fixed in" older versions will be disclosed later. Every other release and every post is an ordinary line. A release whose notes can't be read stays unseen and the old validators are kept, so the next ask fetches the whole feed again. After 30 minutes the release goes out as an ordinary line marked as not judged.

A release may describe a security fix in plain language before its separate advisory appears. Bitcoin Core's advisory posts are therefore the main trigger; a release alone need not qualify as urgent. As with the news feeds, the first read saves everything as seen and alerts nobody, and an outage of 30 minutes gives one line.

## First-mover watch

`bun scripts/first-mover-watch.ts` reads, once a day and with code only, what the organisations that would have to act first on a warning sign change in their own public code review. The lead keeps the private list at `first-mover-watch/list.json` in the data folder: each entry names a sign, its words and its Gerrit sources (host, optional project, main branch, time zone, and `bugTracker: "chromium"` where the Chromium tracker applies); `docs/first-mover-watch.example.json` holds one public entry. A missing or invalid list prints one line and exits 1.

Each source is one Gerrit REST search (`/changes/?q=`) with the words as `message:` terms on the main branch; the reply's `)]}'` prefix is stripped. Gerrit's `after:` matches a change's last update, so the query starts a day early and code keeps a change only by its own created time. A word counts whole, with spaces and hyphens alike, and words listed in `capitalsOnly` count only in capitals. Subjects starting "Roll " (automatic library rolls) are left out. Changes whose status is `ABANDONED` are not matches. Pages of 100 stop at ten; a source that reaches the cap is recorded as incomplete, never as nothing found. Account fields are never read, so no developer name or email reaches a record.

A matching change gets these hurry marks, each with its evidence: off-hours (created or merged on a weekend, or on a Friday from 17:00, in the source's zone); copies (other branches holding the same Change-Id or a cherry-pick of the change, created within 72 hours after its merge; wide at three or more branches); distrust (a fixed word list in `src/first-mover-watch.ts`); and restricted-bug, only on a Chromium tracker source, when a bug in the `Bug:` or `Fixed:` footer is refused to signed-out readers. Merge commits (two or more current-commit parents) and cherry-picks (a Gerrit origin or a `(cherry picked from commit <hex>)` message line) keep their other marks but get no bug IDs, probes or restricted-bug mark. Chromium's release copies take a new Change-Id and name the main change as their origin, so the copies lookup asks for both. The bug probe reads `issues.chromium.org/action/issues/<id>`: 200 for a public bug, 403 for a restricted one. That 403 is the answer, so this probe alone does not start the host's 24-hour refusal pause; a 429 or block page still does. At most 20 bug probes a run, only for changes that already carry a mark: first those a restricted bug would flag, then flagged changes (the bug sets their story), then the rest.

A change is flagged under rule B: a wide copies mark, or two different marks except exactly off-hours with restricted-bug (routine Chromium security work); three or more marks always flag. Rule B was fixed before its first replay and is not tuned after a replay. A flagged change's story is the lowest-numbered restricted bug it cites, or the change itself when it cites none. Every match is kept in `first-mover-watch/days/<UTC day>.json`, with each flagged change's story; only new stories are told, one line each, in one notice to the `watchTriage` conversation (the lead when none is set), under a header that authorizes no order and no phone notification. `state.json` keeps each story told for 30 days; a later flag under it stays in the day file and is not sent again. A flag leads at most to a why-read. A source failing or stopping incomplete three runs in a row sends one job-problem notice there. `--dry-run` reads without saving or sending; `--from YYYY-MM-DD --to YYYY-MM-DD --report <file>` replays a past window with no sends and no state. Every host goes through the shared polite pacing.

Next sources, from an earlier source sweep, not read here: GitHub repositories (OpenSSL, OpenSSH, rustls, libsecp256k1, Bitcoin Core, the BIPs, the NSS mirror) through the REST API and atom feeds within the unauthenticated hourly limit; Delving Bitcoin's `/latest.json` and search; the Chrome Releases feed with the Chromium tag logs that show what a release contains; and Mozilla's Bugzilla, where "not authorized" marks a restricted bug. Blog posts and advisories need a model to read and stay out of this code-only watch.

## Reddit reader

Disabled because the sources forbid automated collection. `read_reddit`
makes no Reddit, Tradestie or issuer requests and returns one plain line:

> Reddit reading is off because Reddit and Tradestie forbid automated collection.

The existing snapshots and cache files are left alone. Parser helpers remain for
saved evidence, but there is no live collection path, login or substitute provider.
