import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { TAPE_ROWS, GIANTS } from "../web/js/market-tape.js";
import { summarizeOptionActivity } from "../src/calc/options";
import { initAgreements } from "../src/agreements";
import { writeDeskViewLocked } from "../src/desk-view";
import { writeWeeklyPageAtomic } from "../src/weekly-page";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { loadedDataDir } from "../src/config";
import { realHistoryFile } from "../src/web/market-history";
import { PUBLISHED_CALENDAR, sessionClock, settledUSSessionDate, usRegularCloseMinute } from "../src/data/volume";
import { sessionInstant } from "../src/price-watch-model";
import { CLOSE_SYMBOLS } from "../src/web/closing-prices";
import { demoBars, demoCloses } from "./demo-market";

/** Fresh, fully synthetic provider-shaped files. No owner data, credentials or network.
 * One set of closes and one euro rate feed every file, so the account, its statements, the price
 * bars and the notes agree. History ends on the last finished US trading day before `now`. */
export function generateDemoData(directory = mkdtempSync(join(tmpdir(), "oml-desk-demo-")), now = new Date()) {
  const requested = resolve(directory), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (existsSync(requested) && readdirSync(requested).length) throw new Error("Demo output must be a fresh empty directory.");
  // The stores refuse a linked folder anywhere on a data path, and macOS keeps its temporary
  // folder under /var, a link to /private/var, so the demo works in the folder's real path.
  mkdirSync(requested, { recursive: true });
  const dir = realpathSync(requested);
  // The closing rebuild reaches config() through the desk's time zone (book-state's deskDate). A
  // config already cached for another folder would steer this process, a demo site included, at
  // that folder's data, so refuse before writing anything.
  const loaded = loadedDataDir();
  if (loaded && loaded !== dir) throw new Error("Demo data needs a process whose desk config is not yet loaded for another folder.");
  const put = (name: string, value: unknown) => {
    const file = join(dir, name); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };

  // Days. `today` is New York's date, `last` the last finished US session.
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  const add = (date: string, days: number) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);
  const weekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
  const isSession = (date: string) => date >= PUBLISHED_CALENDAR.first && date <= PUBLISHED_CALENDAR.last ? usRegularCloseMinute(date) !== undefined : ![0, 6].includes(weekday(date));
  const session = (date: string, step: number) => { for (let left = Math.abs(step); left; left--) do date = add(date, Math.sign(step)); while (!isSession(date)); return date; };
  const closeAt = (date: string) => sessionInstant(date, usRegularCloseMinute(date) ?? 960);
  /** The last trading day of the week that holds `date`: the usual option expiry. */
  const expiry = (date: string) => { let day = add(date, 5 - weekday(date)); while (!isSession(day)) day = add(day, -1); return day; };
  const today = sessionClock(now.toISOString()).date, last = settledUSSessionDate(now.toISOString());
  const ahead = (sessions: number) => session(today, sessions);
  const dates = [last]; while (dates.length < 450) dates.unshift(session(dates[0]!, -1));
  const at = iso(closeAt(last) - 60_000), time = Date.parse(at);
  // The newest session before today: what a morning note could see and what the newest broker statement
  // covers. The broker writes a day's statement overnight, so until then the account is the live reading.
  const seen = last === today ? dates.length - 2 : dates.length - 1;

  const names = ["AAA", "BBB", "CCC", "DDD"];
  put("desk.config.json", { timeZone, omlDir: "sources", universesFile: "sources/universes.json", benchmark: "SPY", riskFreeRate: 0.04,
    wealth: { comparators: { currency: "EUR", primary: { symbol: "SPY", currency: "USD" }, nasdaq: { symbol: "QQQ", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" } } },
    marketdata: { dailyBudget: 0, reserveFloor: 0 }, ibkr: { timeoutMs: 10 } });
  put("sources/universes.json", { universes: { "Synthetic technology": ["AAA", "BBB"], "Synthetic industry": ["CCC", "DDD"], ...Object.fromEntries(Array.from({length:20},(_,i)=>[`Synthetic theme ${String(i+1).padStart(2,"0")}`, ["AAA","BBB","CCC","DDD"].filter((_,j)=>(i+j)%3!==0)])) } });
  put("DEMO.json", { synthetic: true, generatedAt: now.toISOString(), symbols: names });

  // Prices. One series per name; `closes` lines up with `dates`.
  const closes = new Map<string, number[]>(), marks = new Map<string, number>();
  const proxies = ["SPY", "QQQ", "IWM", "RSP", "DIA", "SMH", "XLK", "XLF", "XLE", "XLY", "XLP", "TLT", "HYG", "GLD", "SLV", "USO", "UNG", "IBIT", "VIXY", "FXI", "EWY", "VGK", "EWJ", "EURUSD"];
  [...names, ...proxies].forEach((symbol, n) => {
    const series = demoBars(symbol, dates, { usual: 800_000 + n * 70_000, last: 1 + n % 4 * 0.8 });
    closes.set(symbol, series.map(bar => bar.close)); marks.set(symbol, series.at(-1)!.close);
    put(`sources/data/market-history/${symbol.toLowerCase()}.json`, { series: { TRADES: series } });
  });
  const identities=[...TAPE_ROWS.filter(r=>r.realSymbol).map(r=>({symbol:r.realSymbol!,currency:r.currency})),...TAPE_ROWS.filter(r=>r.futuresSymbol).map(r=>({symbol:r.futuresSymbol!,currency:'USD'})),...GIANTS.map(([symbol])=>({symbol:symbol!,currency:'USD'}))];
  for(const [n,identity] of identities.entries()){
    const {symbol,currency}=identity, series=demoBars(symbol,dates,{usual:1_000_000*(1+n%3),last:1}).map(bar=>({...bar,provenance:{source:'synthetic',currency}}));
    if(TAPE_ROWS.some(r=>r.realSymbol===symbol)||symbol.includes('='))put(`cache/market-real/${encodeURIComponent(symbol)}.json`,realHistoryFile(symbol,currency,series,today));
    else put(`sources/data/market-history/${symbol.toLowerCase()}.json`,{series:{TRADES:series}});
  }
  // Euros per dollar, rounded once: the statements, the account reading and the fund all use these numbers.
  const euros = closes.get("EURUSD")!.map(usd => Number((1 / usd).toFixed(6))), end = dates.length - 1;
  // A euro bitcoin fund that follows bitcoin's own series and the same euro rate.
  const fundMark = 62, bitcoin = demoCloses("BTC-USD", dates.length), perCoin = fundMark / (bitcoin[end]! * euros[end]!);
  const fund = bitcoin.map((usd, i) => Number((usd * euros[i]! * perCoin).toFixed(4)));
  put("sources/data/market-history/synbtc.json", { series: { TRADES: dates.map((date, i) => ({ date, open: fund[Math.max(0, i - 1)]!, high: Math.max(fund[Math.max(0, i - 1)]!, fund[i]!) * 1.003, low: Math.min(fund[Math.max(0, i - 1)]!, fund[i]!) * 0.997, close: fund[i]!, volume: 250_000, provenance: { source: "synthetic", currency: "EUR" } })) } });
  // The regular-session closes the site saves each evening.
  for (const symbol of [...CLOSE_SYMBOLS, ...names]) {
    const series = closes.get(symbol)!, price = series[end]!, previousClose = series[end - 1]!;
    put(`cache/site-closes/${last}/${symbol}.json`, { attemptedAt: iso(closeAt(last)), price: { symbol, currency: "USD", price, at: iso(closeAt(last)), observedAt: iso(closeAt(last)), source: "Synthetic", label: "Synthetic",
      sessionClose: last, quoteDay: last, previousClose, previousCloseDate: dates[end - 1]!, changePct: (price / previousClose - 1) * 100 } });
  }

  // The account: exactly 100,000 euros on the last day. The shares never change except for the lots
  // sold along the way, and there are no deposits, so every earlier value follows from the prices.
  const total = 100_000, qty = [90, 410, 303, 193], costShare = [0.86, 1.07, 0.91, 0.97], fundQty = 100, fundCost = 55;
  // The first weekly expiry after today, so that it stands among this week's dates.
  const put50 = { expiry: expiry(today) > today ? expiry(today) : expiry(add(today, 7)), mark: 0.15, sold: 0.85 };
  const occ = `BBB   ${put50.expiry.replaceAll("-", "").slice(2)}P00050000`;
  const lots = [5, 6, 7, 8, 9, 10, 11, 12, 28, 38, 62, 64].map((back, i) => {
    const symbol = names[i % names.length]!, sold = dates.length - back, opened = sold - (i % 3 ? 25 : 2);
    return { symbol, sold, opened, price: Number((closes.get(symbol)![sold]! * (i % 2 ? 1.004 : 0.996)).toFixed(2)), cost: Number(closes.get(symbol)![opened]!.toFixed(2)) };
  });
  const invested = (i: number) => names.reduce((sum, s, n) => sum + (qty[n]! + 10 * lots.filter(lot => lot.symbol === s && lot.opened <= i && i < lot.sold).length) * closes.get(s)![i]! * euros[i]!, 0)
    + fundQty * fund[i]! - 100 * put50.mark * euros[i]!;
  const cash = Number((total - invested(end)).toFixed(2));
  const cashOn = (i: number) => lots.reduce((sum, lot) => sum + (lot.opened > i ? 10 * lot.cost * euros[lot.opened]! : 0) - (lot.sold > i ? (10 * lot.price - 1) * euros[lot.sold]! : 0), cash);
  const nav = (i: number) => Number((invested(i) + cashOn(i)).toFixed(2));
  const history = 290, start = dates.at(-250)!;
  const stock = names.map((symbol, i) => { const mark = marks.get(symbol)!, cost = Number((mark * costShare[i]!).toFixed(2)); return { symbol, quantity: qty[i]!, mark, cost, value: qty[i]! * mark, profit: qty[i]! * (mark - cost) }; });
  const stated = dates[seen]!, written = iso(closeAt(stated) + 8 * 3600_000), statedFund = fund[seen]!;
  const xml = `<FlexStatement accountId="SYNTHETIC" currency="EUR" fromDate="${start}" toDate="${stated}" whenGenerated="${written}"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="${stated}" total="${nav(seen)}"/><ConversionRate fromCurrency="USD" toCurrency="EUR" rate="${euros[seen]}" reportDate="${stated}"/><CashTransactions></CashTransactions>`
    + stock.map(p => { const mark = closes.get(p.symbol)![seen]!; return `<OpenPosition symbol="${p.symbol}" assetCategory="STK" currency="USD" position="${p.quantity}" positionValue="${p.quantity * mark}" fxRateToBase="${euros[seen]}" markPrice="${mark}" costBasisPrice="${p.cost}" costBasisMoney="${p.quantity * p.cost}" fifoPnlUnrealized="${p.quantity * (mark - p.cost)}" levelOfDetail="SUMMARY"/>`; }).join("")
    + `<OpenPosition symbol="SYNBTC" assetCategory="STK" currency="EUR" position="${fundQty}" positionValue="${fundQty * statedFund}" fxRateToBase="1" markPrice="${statedFund}" costBasisPrice="${fundCost}" costBasisMoney="${fundQty * fundCost}" fifoPnlUnrealized="${fundQty * (statedFund - fundCost)}" levelOfDetail="SUMMARY"/>`
    + `<OpenPosition symbol="${occ}" assetCategory="OPT" currency="USD" underlyingSymbol="BBB" putCall="P" strike="50" expiry="${put50.expiry}" multiplier="100" position="-1" positionValue="${-100 * put50.mark}" fxRateToBase="${euros[seen]}" markPrice="${put50.mark}" costBasisPrice="${put50.sold}" costBasisMoney="${-100 * put50.sold}" fifoPnlUnrealized="${100 * (put50.sold - put50.mark)}" levelOfDetail="SUMMARY"/>`
    + `<CashReportCurrency currency="BASE_SUMMARY" endingCash="${cash}"/></FlexStatement>`;
  put("sources/data/latest.xml", xml);
  // The first sale has two fills, exercising the same daily-decision path as the private view.
  const tradeRows = lots.map((lot, i) => (i === 0 ? [4, 6] : [10]).map(quantity => {
    const common = `symbol="${lot.symbol}" description="Synthetic ${lot.symbol} Corporation" accountId="SYNTHETIC" assetCategory="STK" currency="USD" fxRateToBase="${euros[lot.sold]}" tradeDate="${dates[lot.sold]}" dateTime="${dates[lot.sold]};150000" buySell="SELL" quantity="${quantity}" tradePrice="${lot.price}" fifoPnlRealized="${Number(((lot.price - lot.cost) * quantity).toFixed(2))}" openCloseIndicator="C"`;
    return `<Trade ${common} ibCommission="-${quantity / 10}" levelOfDetail="EXECUTION"/><Lot ${common} levelOfDetail="CLOSED_LOT" openDateTime="${dates[lot.opened]};150000" cost="${Number((lot.cost * quantity).toFixed(2))}"/>`;
  }).join(""));
  // The broker's envelope and one account, as the trade reader requires before it uses a rolling statement.
  put("sources/data/trades-latest.xml", `<FlexQueryResponse queryName="Synthetic trades" type="AF"><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" currency="EUR" fromDate="${start}" toDate="${stated}" whenGenerated="${written}">${tradeRows.join("")}</FlexStatement></FlexStatements></FlexQueryResponse>`);
  const flows = { from: dates.at(-history)!, through: last, currency: "EUR", available: true, transactionDetail: true, rows: [] };
  // More than a year of daily values and native daily statements, for the year's return and the scoreboard.
  for (let i = dates.length - history; i <= end; i++) {
    const date = dates[i]!, value = nav(i), previous = nav(i - 1);
    const inEuros = (symbol: string) => ({ value: Number((closes.get(symbol)![i]! * euros[i]!).toFixed(4)), currency: "EUR", date, source: "flex_mark" });
    put(`wealth/${date}.json`, { date, observedAt: iso(closeAt(date) + 3600_000), valuationDate: date, source: "flex_eod", accountKey: createHash("sha256").update("SYNTHETIC").digest("hex"), currency: "EUR", nav: value,
      primary: inEuros("SPY"), nasdaq: inEuros("QQQ"), secondary: inEuros("SPY"), flows: [flows] });
    const body = `<AccountInformation currency="EUR"/><CashTransactions/><ChangeInNAV fromDate="${date}" toDate="${date}" startingValue="${previous}" endingValue="${value}" twr="${100 * (value / previous - 1)}"/><ConversionRate reportDate="${date}" fromCurrency="USD" toCurrency="EUR" rate="${euros[i]}"/>`
      + ["SPY", "QQQ"].map(symbol => `<OpenPosition assetCategory="STK" levelOfDetail="SUMMARY" symbol="${symbol}" currency="USD" markPrice="${closes.get(symbol)![i]}"/>`).join("");
    put(`flex/history/account-${date.replaceAll("-", "")}-${date.replaceAll("-", "")}.xml`, `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="${date}" toDate="${date}">${body}</FlexStatement></FlexStatements></FlexQueryResponse>`);
  }

  const models = ["Codex / demo model", "Claude / demo model", "Gemini / demo model"];
  // Synthetic origins: the desk itself, a public post, a research persona and the owner.
  const origins = ["desk", "x:@synthetic_poster", "persona:value-skeptic", "owner"];
  put("ideas.jsonl", Array.from({ length: 12 }, (_, i) => {
    const symbol = names[i % names.length]!, day = dates.length - 45 + i * 3;
    return JSON.stringify({ id: `demo-${i}`, createdAt: `${dates[day]}T15:00:00Z`, source: i % 2 ? "background" : "interactive", origin: origins[i % origins.length],
      model: models[i % 3], symbol, action: i % 4 === 3 ? "skip" : "buy", deskView: i % 4 === 3 ? "skip" : "act", direction: "long", bucket: "active",
      horizonDays: i < 6 ? 14 : 45, sizePctNav: 2, exitPrice: closes.get(symbol)![day]! * 0.93, catalystDate: ahead(3),
      ...(i > 8 ? { entryMax: marks.get(symbol)! * 0.98, fillBy: ahead(4) } : {}),
      thesis: "Synthetic agent research: improving demand and operating margins; compare the next report with expectations.", invalidation: "Demand fails to improve within the stated horizon." });
  }).join("\n") + "\n");
  for (let i = 0; i < 5; i++) put(`notes/${last}--demo-${i}.md`, `---\ntitle: ${JSON.stringify(i === 0 ? "Alert: AAA earnings approaching" : `Synthetic research ${i}`)}\ncreatedAt: ${add(today, -i)}T10:00:00Z\nsource: background\nsymbols: ["AAA"]\nsources: []\n---\n${i === 0 ? `Synthetic earnings report is due on ${ahead(3)}; the agent left this reminder.` : "Synthetic sector research: orders improved while pricing remained stable. This is generated demo content."}\n`);
  // Synthetic agent reports in the job title conventions (jobs/*.md), so every dashboard panel has content.
  // Their figures are read from the same bars as the pages.
  const px = (symbol: string, f = 1) => (marks.get(symbol)! * f).toFixed(2);
  const move = (symbol: string, sessions: number) => (closes.get(symbol)![end]! / closes.get(symbol)![end - sessions]! - 1) * 100;
  const above50 = (day: number) => names.filter(s => closes.get(s)![day]! > closes.get(s)!.slice(day - 49, day + 1).reduce((a, b) => a + b, 0) / 50).length;
  const industryGap = (move("CCC", 20) + move("DDD", 20)) / 2 - move("SPY", 20), belowHigh = (1 - marks.get("BBB")! / Math.max(...closes.get("BBB")!.slice(-252))) * 100;
  const clock = (day: string, minute: number) => iso(sessionInstant(day, minute)), before = session(today, -1);
  const reports: [string, string, string, string[], string][] = [
    ["premarket", `Pre-market ${today}`, clock(today, 465), ["AAA", "BBB", "CCC"], `Data as of the ${dates[seen]} close (EOD bars), account from the synthetic EOD statement.

**Call:** Hold the book and keep the cash. Add BBB only on a pullback to ${px("BBB", 0.98)} or lower; let AAA's report on ${ahead(3)} decide the next step.

## What changed overnight
- ${above50(seen)} of the 4 synthetic names closed above their 50-day average; leadership stays narrow.
- Two synthetic officers bought AAA shares on the open market (demo Form 4 filings).
- No macro release dates in the cached calendar before the open.

## Ideas
| # | Idea | Bucket | Size | Entry | Exit | Horizon |
|---|------|--------|------|-------|------|---------|
| 1 | BBB shares | active | 2% | ${px("BBB", 0.98)} | ${px("BBB", 0.93)} | 45 days |
| 2 | AAA, wait for the report | active | 0% | after ${ahead(3)} | — | 1 week |
| 3 | Keep cash for the pullback | cash | — | — | — | — |

## Watch
- AAA support near **${px("AAA", 0.98)}**; a close below it weakens the setup.
- CCC catalyst on ${ahead(3)}; DDD volume has been picking up.

Sources: [synthetic filing index](https://example.com/synthetic/filings), [synthetic calendar](https://example.com/synthetic/calendar).`],
    ["postclose", `Post-close ${last}`, iso(closeAt(last) + 30 * 60_000), ["DDD", "CCC"], `Data as of the ${last} close.

**Call:** No change. DDD closed ${move("DDD", 1) < 0 ? "down" : "up"} ${Math.abs(move("DDD", 1)).toFixed(1)}% on **3.4×** its 20-day volume; that is attention, not a breakout.

- CCC stayed above support; the pending entry is still ${px("CCC", 0.98)} or lower.
- The synthetic industry basket ${industryGap < 0 ? "lagged" : "led"} the benchmark by ${Math.abs(industryGap).toFixed(1)} percentage points over four weeks.`],
    ["research", `Research ${before}: BBB`, clock(before, 195), ["BBB"], `**Thesis:** synthetic BBB grew revenue 11% year over year with stable 60% gross margins.

1. Priced in: the stock sits ${belowHigh.toFixed(1)}% under its highest close of the year, so part of the improvement is already paid for.
2. What would change the view: a close under ${px("BBB", 0.93)}.

> Generated demo research; not a real company.`],
    ["newswatch", `Newswatch ${today} 06:10 ET`, clock(today, 370), ["AAA"], `Nothing material overnight for the book. The synthetic AAA 8-K (item 2.02) only confirms the date of the next report.`],
    ["angles", `Angles ${today}: value skeptic on CCC`, clock(today, 300), ["CCC"], `A skeptical read: CCC's margins are flat and the multiple already assumes improvement. *Skip unless the report beats.*`],
    ["tool", "Tool request: theme-wide options flow by strike", `${add(today, -2)}T07:00:00Z`, [], `The options activity view stops at 20 names. A theme-wide summary by strike would let the pre-market job compare flows without twenty separate reads.`],
  ];
  reports.forEach(([slug, title, createdAt, symbols, body]) => put(`notes/${createdAt.slice(0, 10)}--demo-${slug}.md`, `---\ntitle: ${JSON.stringify(title)}\ncreatedAt: ${createdAt}\nsource: background\nsymbols: ${JSON.stringify(symbols)}\nsources: []\n---\n${body}\n`));
  // The run log behind those reports.
  put("logs/runs.jsonl", reports.filter(([slug]) => slug !== "tool").map(([job, , createdAt], i) => JSON.stringify({ job, startedAt: iso(Date.parse(createdAt) - (6 + i) * 60_000), endedAt: createdAt, engine: models[i % 3]!.split(" / ")[0], model: "demo model", exitCode: 0, marketDataCredits: 0 })).join("\n") + "\n");
  const secText = (name: string, value: unknown) => put(`cache/sec/${name}`, { at: time, text: typeof value === "string" ? value : JSON.stringify(value) });
  secText("company_tickers.json", Object.fromEntries(names.map((ticker, i) => [i, { cik_str: 900000001 + i, ticker, title: `Synthetic ${ticker} Corporation` }])));
  /** The fiscal quarter a report on that day covers: the one that ended about a month earlier. */
  const fiscal = (report: string) => { const [year, month] = add(report, -30).split("-").map(Number); return { fiscalYear: year!, fiscalQuarter: Math.ceil(month! / 3) }; };
  names.forEach((symbol, n) => {
    const cik = String(900000001 + n).padStart(10, "0");
    const price = marks.get(symbol)!;
    const url = `https://api.marketdata.app/v1/stocks/quotes/${symbol}/?mode=cached`;
    put(`cache/md/${createHash("sha1").update(url).digest("hex")}.json`, { at: time, body: { s: "ok", symbol: [symbol], last: [price], updated: [time / 1000], currency: ["USD"] } });
    const reported = dates.at(-60 + n)!, next = ahead(3 + n);
    put(`cache/earnings/${symbol}.json`, { fetched: last, fetchedAt: at, rows: [
      { ...fiscal(reported), reportDate: reported, reportTime: "after close", estimatedEPS: 1.2, reportedEPS: 1.38, currency: "USD", updated: at },
      { ...fiscal(next), reportDate: next, reportTime: "after close", estimatedEPS: 1.45, currency: "USD", updated: at },
    ] });
    const formRefs = [0, 1, 2].map((i) => `${cik}-26-${String(i + 1).padStart(6, "0")}`);
    secText(`submissions-${cik}.json`, { filings: { recent: { form: ["4", "4", "8-K"], filingDate: [last, last, last], accessionNumber: formRefs, primaryDocument: ["form4.xml", "form4.xml", "event.htm"], items: ["", "", "2.02,9.01"] } } });
    for (let i = 0; i < 2; i++) secText(`f4-${formRefs[i]}.json`, `<ownershipDocument><reportingOwner><reportingOwnerId><rptOwnerCik>${910000000 + n * 2 + i}</rptOwnerCik><rptOwnerName>Synthetic Officer ${i}</rptOwnerName></reportingOwnerId><reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>${i ? "CFO" : "CEO"}</officerTitle></reportingOwnerRelationship></reportingOwner><nonDerivativeTable><nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>${last}</value></transactionDate><transactionCoding><transactionCode>P</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>1000</value></transactionShares><transactionPricePerShare><value>${price}</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts></nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`);
    const quarters = Array.from({ length: 8 }, (_, i) => {
      const end = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3 - (8 - i) * 3, 0));
      const start = new Date(Date.UTC(end.getUTCFullYear(), Math.floor(end.getUTCMonth() / 3) * 3, 1));
      return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10), accn: `${cik}-26-${String(10 + i).padStart(6, "0")}`, filed: add(end.toISOString().slice(0, 10), 35), form: "10-Q" };
    });
    const facts = Object.fromEntries(Object.entries({ Revenues: 1e9, GrossProfit: 6e8, OperatingIncomeLoss: 2e8, NetIncomeLoss: 1.2e8, NetCashProvidedByUsedInOperatingActivities: 2.5e8, PaymentsToAcquirePropertyPlantAndEquipment: 6e7, CommonStockSharesOutstanding: 5e7, CashAndCashEquivalentsAtCarryingValue: 4e8, DebtCurrent: 1e8, LongTermDebtNoncurrent: 2e8 }).map(([tag, value]) => [tag, { units: { [tag === "CommonStockSharesOutstanding" ? "shares" : "USD"]: quarters.map((q, i) => ({ ...q, ...(tag === "CommonStockSharesOutstanding" || /Debt|CashAnd/.test(tag) ? { start: undefined } : {}), val: value * (1 + i * 0.03) })) } }]));
    secText(`companyfacts-${cik}.json`, { cik: Number(cik), entityName: `Synthetic ${symbol}`, facts: { "us-gaap": facts } });
    dates.forEach((date, i) => {
      if (i <= end - 35) return;
      const observedAt = iso(closeAt(date) - 60_000), underlying = closes.get(symbol)![i]!;
      const contracts = [21, 42, 63].flatMap((days) => ["C", "P"].flatMap((right) => [0.9, 1, 1.1].map((m, j) => ({
        occSymbol: `${symbol}-${days}-${right}-${j}`, expiration: expiry(add(date, days)), right, strike: Math.round(underlying * m), impliedVolatility: 0.24 + days / 2000 + Math.sin(i / 5) * 0.025 + (right === "P" ? 0.03 : 0),
        delta: (right === "P" ? -1 : 1) * (right === "P" ? [0.25, 0.5, 0.75][j]! : [0.75, 0.5, 0.25][j]!), quoteAsOf: observedAt, bid: 1.5, ask: 1.7,
      }))));
      put(`sources/data/options-chain/${symbol}/${date}.json`, { asOf: observedAt, underlyingPrice: underlying, greeksProvenance: { source: "provider" }, contracts });
      if (date === last) {
        const summary = summarizeOptionActivity(contracts.map((r, i) => ({ optionSymbol: r.occSymbol, expiration: r.expiration, side: r.right === "C" ? "call" : "put", strike: r.strike, updated: observedAt, volume: (i + 1) * 40, openInterest: (i + 1) * 130 })));
        put(`cache/options-activity/${symbol}/${date}.json`, { ...summary, observedAt, expiryRange: { from: date, to: add(date, 63) } });
      }
    });
  });
  const macro: Record<string, number> = { "BOE-RPQB75A": 900000, [`PBOC-ASSETS-${now.getUTCFullYear()}`]: 450000 };
  for (const [id, base] of Object.entries(macro)) {
    const units = id.startsWith("BOE") ? "Millions of Pounds" : "100 Million Yuan";
    put(`cache/fred/${id.replace(/[^A-Z0-9_]/gi, "")}.json`, { at: time, start: add(today, -900), data: { id: id.startsWith("BOE") ? "RPQB75A" : id.startsWith("PBOC") ? "PBOC_ASSETS" : id, title: `Synthetic ${id}`, units, frequency: id.startsWith("BOE") ? "Quarterly" : "Monthly", obs: dates.map((date, i) => ({ date, value: base * (1 + Math.sin(i / 50) * 0.015) })) } });
  }
  // Same layout as src/data/finra.ts: one partitions read, then one entry per cycle and symbol.
  const settlementDate = dates.at(-12)!;
  put("cache/finra/partitions.json", { at: time, data: { partitionFields: ["settlementDate"], availablePartitions: [{ partitions: [settlementDate] }] } });
  names.forEach((symbol, i) => put(`cache/finra/${settlementDate}-${encodeURIComponent(symbol)}.json`, { at: time, data: [{ symbolCode: symbol, issueName: `Synthetic ${symbol}`, marketClassCode: "NASDAQ",
    currentShortPositionQuantity: 1200000 + i * 100000, averageDailyVolumeQuantity: 800000, daysToCoverQuantity: 1.5, settlementDate, revisionFlag: null, stockSplitFlag: null }] }));
  // The first page is built from the same fictional records as the tools, never
  // from a display-only snapshot. Dates roll with demo generation.
  const demoAt = now.toISOString(), demoDay = new Intl.DateTimeFormat('sv-SE', {timeZone}).format(now);
  const week = add(demoDay,-weekday(demoDay));
  put("cache/crypto/market.json", { at: now.getTime(), data: { observedAt: demoAt, assets: ["BTC", "ETH"].map(symbol => { const [previous, value] = demoCloses(`${symbol}-USD`, 2) as [number, number];
    return { symbol, spot: { priceUsd: { value, asOf: demoAt, source: "synthetic" }, changes: { d1: { pct: Number(((value / previous - 1) * 100).toFixed(2)), asOf: demoAt, source: "synthetic" } } } }; }), method: "Entirely synthetic demo; not provider observations." } });
  put("calendar.json", { checkedAt: today, through: add(today, 60), events: ([[2, "08:30", "US consumer prices (fictional date)"], [4, "08:30", "US jobs report (fictional date)"], [9, "14:00", "Federal Reserve decision (fictional date)"], [14, "08:30", "US retail sales (fictional date)"], [30, "08:30", "US consumer prices (fictional date)"]] as const)
    .map(([sessions, time, title]) => ({ date: ahead(sessions), time, timeZone: "America/New_York", title, source: "https://example.com/synthetic/calendar" })) });
  // An order for the current session, or for the next one when today's has closed.
  const orderDay = isSession(today) && now.getTime() < closeAt(today) ? today : ahead(1);
  const future = ahead(4), intentAt = new Date(now.getTime()-30*60_000).toISOString();
  const demoLimit = Math.round(marks.get('AAA')!*100)/100;
  const demoOrder = {id:'first-demo-order',createdAt:intentAt,source:'interactive',origin:'owner',model:'Codex / fictional demo',symbol:'AAA',action:'buy',direction:'long',bucket:'active',horizonDays:30,sizePctNav:1.2,entryMax:demoLimit,fillBy:future,
    orderIntent:{kind:'limit',side:'buy',price:demoLimit,currency:'USD',unit:'share',validUntil:orderDay,state:'open',quantity:12,placeAfter:'09:45'},thesis:'Fictional demand improved; buy only at the stated limit.',invalidation:'A close below the fictional sell line.'};
  const existingIdeas=readFileSync(join(dir,'ideas.jsonl'),'utf8');
  put('ideas.jsonl',existingIdeas+JSON.stringify(demoOrder)+'\n');
  const demoPlan = [
    { id: 'first-demo-step', tag: 'owner' as const, title: 'Buy Synthetic AAA', date: orderDay, condition: 'Only at the stated limit', state: 'next' as const, symbol: 'AAA', ideaId: demoOrder.id, sizePctNav: 1.2, cashAfterPct: 18 },
    { id: 'first-demo-cash', tag: 'owner' as const, title: 'Deploy free cash into the best confirmed setups', date: future, condition: 'Wait for the next results', state: 'waiting' as const, cashMaxPct: 20, cashAfterPct: 18 },
  ];
  const demoLevels = [
    { id: 'demo-aaa-sell', tag: 'owner' as const, kind: 'sell-line' as const, symbol: 'AAA', op: 'below' as const, level: Math.round(demoLimit * .93 * 100) / 100, basis: 'close' as const, note: 'Review the active position if demand weakens.', until: future },
    { id: 'demo-ccc-alert', tag: 'owner' as const, kind: 'alert' as const, symbol: 'CCC', op: 'above' as const, level: Math.round(marks.get('CCC')! * 1.04 * 100) / 100, basis: 'touch' as const, note: 'Review the confirmed results before adding.', until: future },
  ];
  const demoLabels = names.map((symbol, i) => ({
    symbol, tag: 'owner' as const,
    label: (i === 0 ? 'trade' : i === 1 ? 'conviction' : 'core') as 'trade' | 'conviction' | 'core',
    call: 'Fictional demand and cash-flow view.',
  }));
  initAgreements(dir, {
    version: 1,
    revision: 0,
    updatedAt: intentAt,
    pots: [{ pot: 'play', tag: 'owner', capPct: 12, moveAbovePct: 20 }],
    bets: [],
    labels: demoLabels,
    levels: demoLevels,
    events: [],
    plan: demoPlan,
    stress: [],
    fundMap: [],
    standingPlanOverrides: [],
    rules: [
      { id: 'demo-breadth-switch', tag: 'owner', kind: 'switch_action', date: demoDay, summary: 'Hold back new buys while breadth stays weak — red line: breadth under 30% for two sessions' },
    ],
  }, { actor: 'demo', source: 'synthetic-demo', ownerWords: 'Fictional demo agreements only.', now: intentAt });
  writeDeskViewLocked(dir, {
    version: 1,
    updatedAt: demoAt,
    view: {
      asOf: demoDay,
      risk: 'A rotation inside growth. Wait for confirmed results before using the next cash tranche.',
      fact: 'The view weakens if fictional demand slows while borrowing costs rise.',
      nextEuro: 'Hold free cash until the next fictional results confirm demand.',
    },
    holdings: names.map((symbol, i) => ({
      symbol,
      stance: 'hold' as const,
      test: i === 0 ? 'Keep the fictional active trade sized to its sell line.' : 'Fictional demand and cash-flow test.',
    })),
    signs: [],
    outside: [],
  });
  writeWeeklyPageAtomic(dir, demoDay, [
    '---',
    `title: Fictional weekly view — ${demoDay}`,
    `updated: ${demoDay}`,
    'status: current',
    'sources: []',
    '---',
    '## Now',
    '### Result',
    'Synthetic demo portfolio tracked against fictional indexes.',
    '',
    '### Risk now',
    'A rotation inside growth. Wait for confirmed results before using the next cash tranche.',
    '',
    '### Big bets',
    '- Synthetic technology: hold while demand stays firm.',
    '',
    '### Swaps',
    '- No fictional swaps pending.',
    '',
    '### Decisions',
    '- Wait for the next synthetic results before deploying more cash.',
    '',
    '## Decided',
    `- ${demoDay}: All names, decisions and market readings here are fictional.`,
    '',
    '## Replaced',
    '- No earlier fictional view.',
    '',
  ].join('\n'));
  // The live reading holds the same positions as the statement. A euro plan instrument shows a goal without inventing FX.
  const positions=[...stock.map(p=>({symbol:p.symbol,secType:'STK',currency:'USD',quantity:p.quantity,marketPrice:p.mark,marketValue:p.value,avgCost:p.cost,unrealizedPnl:p.profit})),
    {symbol:'SYNBTC',secType:'STK',currency:'EUR',quantity:fundQty,marketPrice:fundMark,marketValue:fundQty*fundMark,avgCost:fundCost,unrealizedPnl:fundQty*(fundMark-fundCost)},
    {symbol:occ,secType:'OPT',currency:'USD',quantity:-1,marketPrice:put50.mark,marketValue:-100*put50.mark,avgCost:put50.sold,unrealizedPnl:100*(put50.sold-put50.mark),option:{underlying:'BBB',right:'P',strike:50,expiry:put50.expiry.replaceAll('-',''),multiplier:100}}];
  put(`account-readings/${demoAt.replaceAll(':','-')}.json`,{fetchedAt:demoAt,account:'SYNTHETIC',accounts:1,baseCurrency:'EUR',netLiquidation:total,totalCash:cash,fx:{EUR:1,USD:euros[end]!},positions,fills:[],restingOrders:{coverage:'complete',asOf:demoAt,orders:[],note:'Fictional account has no resting orders.'}});
  const demoConfig=JSON.parse(readFileSync(join(dir,'desk.config.json'),'utf8'));
  demoConfig.dailyPage={instruments:Object.fromEntries([...names.map(symbol=>[symbol,{name:`Synthetic ${symbol} Corporation`,kind:'company',currency:'USD'}]),['SYNBTC',{name:'Fictional bitcoin fund',kind:'fund',currency:'EUR'}]])};
  put('desk.config.json',demoConfig);
  // Bitcoin trades every day: the sessions carry the price bars' values and the days between them are filled in evenly.
  const longDates=[...dates]; while(longDates[0]!>add(last,-2210))longDates.unshift(session(longDates[0]!,-1));
  const known=longDates.map((date,i)=>({day:Date.parse(date)/864e5,close:demoCloses('BTC-USD',longDates.length)[i]!})), through=add(demoAt.slice(0,10),-1);
  let next=0;
  const bitcoinBars=Array.from({length:2200},(_,i)=>{
    const date=add(through,i-2199),day=Date.parse(date)/864e5;
    while(next<known.length&&known[next]!.day<day)next++;
    const right=known[Math.min(next,known.length-1)]!,left=known[Math.max(0,next-1)]!,part=right.day>left.day?Math.min(1,(day-left.day)/(right.day-left.day)):1;
    return {date,close:Number((left.close*(right.close/left.close)**part).toFixed(2))};
  });
  put('market-history/btc.json',{series:{TRADES:bitcoinBars}});
  put('standing-plans.json',[{planId:'fictional-bitcoin-plan',name:'Fictional bitcoin plan',confirmedOn:week,firstWeek:week,instruments:[{symbol:'SYNBTC',currency:'EUR'}],scoreSymbol:'BTC',averageBars:200,rankBars:900,weekStartDay:0,timeZone,weeklyBaseAmount:400,currency:'EUR',goal:{amount:10000,currency:'EUR'},table:[{min:0,max:33,multiplier:1.25},{min:33,max:67,multiplier:0.75},{min:67,max:100.0000001,multiplier:0.25}],doneBand:[95,105]}]);
  // The saved Sunday lines of the bitcoin sale and buyback rule, all invented.
  const fitSunday=now.getTime()>Date.parse(`${week}T00:00:00Z`)+30*3600_000?week:add(week,-7), fittedAt=`${add(fitSunday,1)}T06:00:00Z`;
  const fit={fitSunday,sundayCloseUSD:bitcoinBars.find(bar=>bar.date===fitSunday)!.close,fittedAt,weighted:false,bands:[[5,52000],[25,66000],[75,108000],[95,135000]].map(([percentile,priceUSD])=>({percentile,priceUSD,slope:1,interceptCentered:1,logDaysCenter:1,observations:2000,objective:1,dualityGap:0}))};
  put('btc-band-rule/fit.json',fit); put('btc-band-rule/history.json',[fit]);
  put('btc-band-rule/ledger.json',{version:1,startsOn:add(fitSunday,-98),baseCurrency:'EUR',saleCashBase:0,entries:[]});
  put('btc-band-rule/current.json',{version:1,planId:'fictional-bitcoin-plan',fit,action:{kind:'none'},noticeAt:null,delivery:null});
  put('logs/btc-band-rule-status.json',{checkedAt:fittedAt,status:'ok'});
  put('bet-cards.jsonl',JSON.stringify({status:'computed',symbol:'AAA',timestamp:new Date(now.getTime()-15*60_000).toISOString(),horizon:future,currentPrice:demoLimit,inputs:{position:{kind:'shares',quantity:12},target:demoLimit*1.2,exit:demoLimit*.93},marketOdds:{aboveTargetPct:24,belowExitPct:18,betweenPct:58},scenarios:[{label:'target',price:demoLimit*1.2,proposed:{pnlPctNav:.24},combined:{pnlPctNav:2.1}},{label:'exit',price:demoLimit*.93,proposed:{pnlPctNav:-.08},combined:{pnlPctNav:-.7}}],lean:{action:'buy',reason:'Fictional evidence improved at a measured size.'}})+'\n');
  put(`notes/${demoDay}--first-demo-change.md`,`---\ntitle: Fictional demand update\ncreatedAt: ${intentAt}\nsource: background\njob: research\nbookImpact: plan\nheadline: Synthetic AAA demand improved; the limit stays unchanged.\nsymbols: ["AAA"]\nsources: []\n---\nFictional results support the existing plan.\n`);
  const decisionAt = new Date(now.getTime() - 40 * 60_000).toISOString();
  put(`notes/${demoDay}--owner-decision.md`,`---\ntitle: Keep the cash buffer until results\ncreatedAt: ${decisionAt}\nsource: interactive\njob: interactive\nbookImpact: plan\nsymbols: []\nsources: []\n---\nOwner: "Keep the cash buffer until results."\n`);
  put('archive/book-2026-12/.book-archive-manifest.json', { version: 1, archivedAt: `${demoDay}T08:00:00Z`, entries: [] });
  put('archive/book-2026-12/portfolio.md', `---\ntitle: Archived synthetic portfolio\nupdated: ${add(demoDay, -3)}\nstatus: current\nsources: []\n---\n## Now\nArchived synthetic portfolio overview for demo inspection.\n## Decided\n## Replaced\n`);
  put('archive/book-2026-12/people.md', `---\ntitle: People and accounts\nupdated: ${add(demoDay, -3)}\nstatus: current\nsources: []\n---\n## Now\nArchived synthetic people read for demo market view.\n## Decided\n## Replaced\n`);
  put('archive/book-2026-12/names/AAA.md', `---\ntitle: Synthetic AAA Corporation\nupdated: ${add(demoDay, -3)}\nstatus: current\nsources: []\n---\n## Now\nArchived synthetic reasoning explaining why AAA sits in the active bucket.\n## Decided\n## Replaced\n`);
  put('level-watch-state.json',{version:1,levels:{},notices:[],observations:Object.fromEntries(demoLevels.map(l=>[l.symbol,{price:marks.get(l.symbol),at:now.getTime()}]))});
  put('level-watch-status.json',{asOf:demoAt,coverage:demoLevels.map(l=>({symbol:l.symbol,state:'current',at:demoAt}))});
  put('account-refresh-status.json',{checkedAt:demoAt,status:'connected',readingAt:demoAt});
  put('logs/broker-status.log',`${iso(now.getTime()-600_000)} connected\n${demoAt} connected\n`);
  const breadth=above50(end);
  put('breadth-watch-status.json',{checkedAt:demoAt,day:last,reading:breadth/names.length*100,coverage:{covered:names.length,members:names.length,fraction:1},status:'watching'});
  const every=(everyMinutes:number)=>({kind:'interval',timeZone:'America/New_York',days:[1,2,3,4,5],start:'04:00',end:'20:00',everyMinutes});
  put('watchers-schedule.json',{watchers:[
    {key:'price-lines',label:'Agreed price lines',cadence:'every 5 minutes on trading days',timing:every(5)},
    {key:'account',label:'Account reading',cadence:'every 10 minutes on trading days',timing:every(10)},
    {key:'broker',label:'Broker connection',cadence:'every 10 minutes on trading days',timing:every(10)},
    {key:'btc-reading',label:'Bitcoin reading',cadence:'every day',timing:{kind:'weekly',timeZone:'UTC',days:[1,2,3,4,5,6,7],time:'06:00'}},
    {key:'btc-band-rule',label:'Bitcoin sale and buyback lines',cadence:'every Monday',timing:{kind:'weekly',timeZone:'UTC',days:[1],time:'06:00'}},
  ]});
  const closed=bitcoinBars.at(-1)!;
  put('btc-reading.json',{asOf:closed.date,computedAt:demoAt,closeUsd:closed.close,temperature:{value:28,zone:'cheap',trainedThrough:add(last,-60),note:'Fictional frozen model reading'},bands:{postedAt:last,source:'https://example.com/fictional-bands',rows:[{name:'Fictional lower band',fromPct:0,toPct:50,lowUsd:60000,highUsd:90000},{name:'Fictional upper band',fromPct:50,toPct:100,lowUsd:90000,highUsd:120000}],floor:{at:add(last,-120),usd:60000},current:'Fictional lower band'}});
  mkdirSync(join(dir,'private/site'),{recursive:true});
  const askDb=new Database(join(dir,'private/site/ask.sqlite'));
  askDb.run('CREATE TABLE turns (seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,words TEXT NOT NULL,context TEXT NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,answer TEXT)');
  askDb.close();
  // book-state's deskDate reads the desk's time zone through config(), which caches
  // its data folder on the first call. Callers point DESK_DATA_DIR at the demo folder only after
  // this returns, so point it there now: otherwise a demo site or probe would cache the private
  // folder and read owner data.
  process.env.DESK_DATA_DIR = dir;
  process.env.OML_DIR = join(dir, 'sources');
  const rebuilt = rebuildStateFromDisk(dir, { trigger: 'demo', now: demoAt });
  if (!rebuilt.ok) throw new Error(`Demo state rebuild failed: ${rebuilt.error}`);
  return dir;
}
if (import.meta.main) {
  generateDemoData(process.argv[2]);
  console.log("Synthetic demo data generated; no network calls or credentials used.");
}
