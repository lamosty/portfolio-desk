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

/** Fresh, fully synthetic provider-shaped files. No owner data, credentials or network. */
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
  const dates: string[] = [];
  for (let i = 650; i >= 1; i--) {
    const day = new Date(now.getTime() - i * 864e5);
    if (![0, 6].includes(day.getUTCDay())) dates.push(day.toISOString().slice(0, 10));
  }
  const today = now.toISOString().slice(0, 10), last = dates.at(-1)!;
  const at = `${last}T19:59:00Z`, time = Date.parse(at);
  const add = (date: string, days: number) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);
  const names = ["AAA", "BBB", "CCC", "DDD"];
  put("desk.config.json", { timeZone, omlDir: "sources", universesFile: "sources/universes.json", benchmark: "SPY", riskFreeRate: 0.04,
    wealth: { comparators: { currency: "EUR", primary: { symbol: "SPY", currency: "USD" }, nasdaq: { symbol: "QQQ", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" } } },
    marketdata: { dailyBudget: 0, reserveFloor: 0 }, ibkr: { timeoutMs: 10 } });
  put("sources/universes.json", { universes: { "Synthetic technology": ["AAA", "BBB"], "Synthetic industry": ["CCC", "DDD"], ...Object.fromEntries(Array.from({length:20},(_,i)=>[`Synthetic theme ${String(i+1).padStart(2,"0")}`, ["AAA","BBB","CCC","DDD"].filter((_,j)=>(i+j)%3!==0)])) } });
  put("DEMO.json", { synthetic: true, generatedAt: now.toISOString(), symbols: names });
  const marks = new Map<string, number>();
  const proxies = ["SPY", "QQQ", "IWM", "RSP", "DIA", "SMH", "XLK", "XLF", "XLE", "XLY", "XLP", "TLT", "HYG", "GLD", "SLV", "USO", "UNG", "IBIT", "VIXY", "FXI", "EWY", "EURUSD"];
  [...names, ...proxies].forEach((symbol, n) => {
    const series = dates.map((date, i) => {
      const close = Number(((symbol === "EURUSD" ? 1.1 : 35 + n * 8) * Math.exp(i * (0.0003 + n % 4 * 0.0001) + Math.sin(i / (5 + n % 3)) * 0.025)).toFixed(4));
      return { date, open: close * 0.995, high: close * 1.014, low: close * 0.988, close,
        volume: Math.round((800_000 + n * 70_000) * (1 + (i === dates.length - 1 ? n % 4 * 0.8 : Math.sin(i) * 0.2))) };
    });
    marks.set(symbol, series.at(-1)!.close);
    put(`sources/data/market-history/${symbol.toLowerCase()}.json`, { series: { TRADES: series } });
  });
  // Real-identity synthetic levels keep scale / currency examples realistic and
  // never let a fund's arbitrary demo share price masquerade as an index level.
  const bases:Record<string,number>={'^GSPC':6800,'^NDX':25000,'^RUT':2300,'^SPXEW':8500,'^DJI':47000,'^SOX':6200,'^STOXX50E':5500,'^N225':49000,'^KS11':3400,'^HSI':26000,'^TNX':5.1,'^VIX':18.4,'CL=F':97.15,'BZ=F':108.82,'NG=F':3.1,'GC=F':4100,'SI=F':50,'HG=F':6.5,'EURUSD=X':1.12,'JPY=X':149,'DX-Y.NYB':103,'NQ=F':25000,'ES=F':6800,'RTY=F':2300,'YM=F':47000,'BTC-USD':85000,'ETH-USD':3200};
  const identities=[...TAPE_ROWS.filter(r=>r.realSymbol).map(r=>({symbol:r.realSymbol!,currency:r.currency})),...TAPE_ROWS.filter(r=>r.futuresSymbol).map(r=>({symbol:r.futuresSymbol!,currency:'USD'})),...GIANTS.map(([symbol])=>({symbol:symbol!,currency:'USD'}))];
  for(const [n,identity] of identities.entries()){
    const {symbol,currency}=identity,base=bases[symbol]??(100+n*4);
    const series=dates.map((date,i)=>({date,close:base*(1+Math.sin(i/8+n)*.018),volume:1_000_000*(1+n%3),provenance:{source:'synthetic',currency}}));
    if(TAPE_ROWS.some(r=>r.realSymbol===symbol)||symbol.includes('='))put(`cache/market-real/${encodeURIComponent(symbol)}.json`,realHistoryFile(symbol,currency,series,today));
    else put(`sources/data/market-history/${symbol.toLowerCase()}.json`,{series:{TRADES:series}});
  }
  const qty = [200, 150, 80, 120];
  const invested = names.reduce((sum, s, i) => sum + marks.get(s)! * qty[i]! * 0.9, 0);
  const start = dates.at(-65)!;
  const xml = `<FlexStatement accountId="SYNTHETIC" currency="EUR" fromDate="${start}" toDate="${last}" whenGenerated="${at}"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="${last}" total="100000"/><ConversionRate fromCurrency="USD" toCurrency="EUR" rate="0.9" reportDate="${last}"/><CashTransactions></CashTransactions>${names.map((s, i) => `<OpenPosition symbol="${s}" assetCategory="STK" currency="USD" position="${qty[i]}" positionValue="${qty[i]! * marks.get(s)!}" fxRateToBase="0.9" markPrice="${marks.get(s)}" costBasisMoney="${qty[i]! * marks.get(s)! * 0.9}" fifoPnlUnrealized="${qty[i]! * marks.get(s)! * 0.1}" levelOfDetail="SUMMARY"/>`).join("")}<CashReportCurrency currency="BASE_SUMMARY" endingCash="${100000 - invested}"/></FlexStatement>`;
  put("sources/data/latest.xml", xml);
  const tradeRows = Array.from({ length: 12 }, (_, i) => {
    const saleOffset = [5,6,7,8,9,10,11,12,28,38,62,64][i]!;
    const s = names[i % names.length]!, soldPrice = marks.get(s)! * (i % 2 ? 1.04 : 0.96), pnl = i % 2 ? -15 : 50;
    // The first sale has two fills, exercising the same daily-decision path as the private view.
    return (i === 0 ? [4, 6] : [10]).map(quantity => {
      const fraction = quantity / 10;
      const common = `symbol="${s}" description="Synthetic ${s} Corporation" accountId="SYNTHETIC" assetCategory="STK" currency="USD" fxRateToBase="0.9" tradeDate="${dates.at(-saleOffset)}" dateTime="${dates.at(-saleOffset)};150000" buySell="SELL" quantity="${quantity}" tradePrice="${soldPrice}" fifoPnlRealized="${pnl * fraction}" openCloseIndicator="C"`;
      return `<Trade ${common} ibCommission="-${fraction}" levelOfDetail="EXECUTION"/><Lot ${common} levelOfDetail="CLOSED_LOT" openDateTime="${dates.at(-saleOffset - (i % 3 ? 25 : 2))};150000" cost="${soldPrice * quantity - pnl * fraction}"/>`;
    }).join("");
  });
  // The broker's envelope and one account, as the trade reader requires before it uses a rolling statement.
  put("sources/data/trades-latest.xml", `<FlexQueryResponse queryName="Synthetic trades" type="AF"><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" currency="EUR" fromDate="${start}" toDate="${last}" whenGenerated="${at}">${tradeRows.join("")}</FlexStatement></FlexStatements></FlexQueryResponse>`);
  const flows = { from: start, through: last, currency: "EUR", available: true, transactionDetail: true, rows: [] };
  dates.slice(-65).forEach((date, i) => put(`wealth/${date}.json`, { date, observedAt: `${date}T21:00:00Z`, valuationDate: date,
    source: "flex_eod", accountKey: createHash("sha256").update("SYNTHETIC").digest("hex"), currency: "EUR", nav: 100000 * (1 + i * 0.0012) / (1 + 64 * 0.0012),
    primary: { value: 400 * (1 + i * 0.0008), currency: "EUR", date, source: "flex_mark" }, nasdaq: { value: 600 * (1 + i * .001), currency: "EUR", date, source: "flex_mark" }, secondary: { value: 400 * (1 + i * .0008), currency: "EUR", date, source: "flex_mark" }, flows: [flows] }));
  // The scoreboard uses native daily statements, including in this synthetic demo.
  dates.slice(-65).forEach((date, i) => {
    const previous = 100000 * (1 + Math.max(0, i - 1) * .0012) / (1 + 64 * .0012);
    const nav = 100000 * (1 + i * .0012) / (1 + 64 * .0012);
    const marks = [["SPY", "USD", 400 * (1 + i * .0008) / .9], ["QQQ", "USD", 600 * (1 + i * .001) / .9]];
    const body = `<AccountInformation currency="EUR"/><CashTransactions/><ChangeInNAV fromDate="${date}" toDate="${date}" startingValue="${previous}" endingValue="${nav}" twr="${100 * (nav / previous - 1)}"/><ConversionRate reportDate="${date}" fromCurrency="USD" toCurrency="EUR" rate="0.9"/>`
      + marks.map(([symbol, currency, price]) => `<OpenPosition assetCategory="STK" levelOfDetail="SUMMARY" symbol="${symbol}" currency="${currency}" markPrice="${price}"/>`).join("");
    put(`flex/history/account-${date.replaceAll("-", "")}-${date.replaceAll("-", "")}.xml`, `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="${date}" toDate="${date}">${body}</FlexStatement></FlexStatements></FlexQueryResponse>`);
  });
  const models = ["Codex / demo model", "Claude / demo model", "Gemini / demo model"];
  // Synthetic origins: the desk itself, a public post, a research persona and the owner.
  const origins = ["desk", "x:@synthetic_poster", "persona:value-skeptic", "owner"];
  put("ideas.jsonl", Array.from({ length: 12 }, (_, i) => {
    const symbol = names[i % names.length]!, created = dates.at(-45 + i * 3)!;
    return JSON.stringify({ id: `demo-${i}`, createdAt: `${created}T14:00:00Z`, source: i % 2 ? "background" : "interactive", origin: origins[i % origins.length],
      model: models[i % 3], symbol, action: i % 4 === 3 ? "skip" : "buy", deskView: i % 4 === 3 ? "skip" : "act", direction: "long", bucket: "active",
      horizonDays: i < 6 ? 14 : 45, sizePctNav: 2, exitPrice: marks.get(symbol)! * 0.93, catalystDate: add(today, 3),
      ...(i > 8 ? { entryMax: marks.get(symbol)! * 0.98, fillBy: add(today, 5) } : {}),
      thesis: "Synthetic agent research: improving demand and operating margins; compare the next report with expectations.", invalidation: "Demand fails to improve within the stated horizon." });
  }).join("\n") + "\n");
  for (let i = 0; i < 5; i++) put(`notes/${last}--demo-${i}.md`, `---\ntitle: ${JSON.stringify(i === 0 ? "Alert: AAA earnings approaching" : `Synthetic research ${i}`)}\ncreatedAt: ${add(today, -i)}T10:00:00Z\nsource: background\nsymbols: ["AAA"]\nsources: []\n---\n${i === 0 ? "Synthetic earnings report is due in three days; the agent left this reminder." : "Synthetic sector research: orders improved while pricing remained stable. This is generated demo content."}\n`);
  // Synthetic agent reports in the job title conventions (jobs/*.md), so every dashboard panel has content.
  const px = (symbol: string, f = 1) => (marks.get(symbol)! * f).toFixed(2);
  const reports: [string, string, string, string[], string][] = [
    ["premarket", `Pre-market ${today}`, `${today}T11:45:00Z`, ["AAA", "BBB", "CCC"], `Data as of the ${last} close (EOD bars), cached quotes from 19:59 UTC on ${last}, account from the synthetic EOD statement.

**Call:** Hold the book and keep the cash. Add BBB only on a pullback to ${px("BBB", 0.98)} or lower; let AAA's report on ${add(today, 3)} decide the next step.

## What changed overnight
- Synthetic technology breadth held at 50% of names above the 50-day average while the benchmark rose; leadership stays narrow.
- Two synthetic officers bought AAA shares on the open market (demo Form 4 filings).
- No macro release dates in the cached calendar before the open.

## Ideas
| # | Idea | Bucket | Size | Entry | Exit | Horizon |
|---|------|--------|------|-------|------|---------|
| 1 | BBB shares | active | 2% | ${px("BBB", 0.98)} | ${px("BBB", 0.93)} | 45 days |
| 2 | AAA, wait for the report | active | 0% | after ${add(today, 3)} | — | 1 week |
| 3 | Keep cash for the pullback | cash | — | — | — | — |

## Watch
- AAA support near **${px("AAA", 0.998)}**; a close below it weakens the setup.
- CCC catalyst on ${add(today, 3)}; DDD volume ran well above its 20-day average.

Sources: [synthetic filing index](https://example.com/synthetic/filings), [synthetic calendar](https://example.com/synthetic/calendar).`],
    ["postclose", `Post-close ${last}`, `${last}T21:30:00Z`, ["DDD", "CCC"], `Data as of the ${last} close.

**Call:** No change. DDD traded at **3.4×** its 20-day volume with a flat close; that is attention, not a breakout.

- CCC stayed above support; the pending entry is still ${px("CCC", 0.98)} or lower.
- The synthetic industry basket lagged the benchmark by 4.4 percentage points over four weeks.`],
    ["research", `Research ${add(today, -1)}: BBB`, `${add(today, -1)}T08:15:00Z`, ["BBB"], `**Thesis:** synthetic BBB grew revenue 11% year over year with stable 60% gross margins.

1. Priced in: the stock sits 1.4% under its 52-week high, so the easy part of the move is done.
2. What would change the view: a close under ${px("BBB", 0.93)}.

> Generated demo research; not a real company.`],
    ["newswatch", `Newswatch ${today} 06:10 ET`, `${today}T10:10:00Z`, ["AAA"], `Nothing material overnight for the book. The synthetic AAA 8-K (item 2.02) repeats last week's results.`],
    ["angles", `Angles ${today}: value skeptic on CCC`, `${today}T09:00:00Z`, ["CCC"], `A skeptical read: CCC's margins are flat and the multiple already assumes improvement. *Skip unless the report beats.*`],
    ["tool", "Tool request: theme-wide options flow by strike", `${add(today, -2)}T07:00:00Z`, [], `The options activity view stops at 20 names. A theme-wide summary by strike would let the pre-market job compare flows without twenty separate reads.`],
  ];
  reports.forEach(([slug, title, createdAt, symbols, body]) => put(`notes/${createdAt.slice(0, 10)}--demo-${slug}.md`, `---\ntitle: ${JSON.stringify(title)}\ncreatedAt: ${createdAt}\nsource: background\nsymbols: ${JSON.stringify(symbols)}\nsources: []\n---\n${body}\n`));
  const secText = (name: string, value: unknown) => put(`cache/sec/${name}`, { at: time, text: typeof value === "string" ? value : JSON.stringify(value) });
  secText("company_tickers.json", Object.fromEntries(names.map((ticker, i) => [i, { cik_str: 900000001 + i, ticker, title: `Synthetic ${ticker} Corporation` }])));
  names.forEach((symbol, n) => {
    const cik = String(900000001 + n).padStart(10, "0");
    const price = marks.get(symbol)!;
    const url = `https://api.marketdata.app/v1/stocks/quotes/${symbol}/?mode=cached`;
    put(`cache/md/${createHash("sha1").update(url).digest("hex")}.json`, { at: time, body: { s: "ok", symbol: [symbol], last: [price], updated: [time / 1000], currency: ["USD"] } });
    put(`cache/earnings/${symbol}.json`, { fetched: last, fetchedAt: at, rows: [
      { fiscalYear: now.getUTCFullYear(), fiscalQuarter: 2, reportDate: dates.at(-5), reportTime: "after close", estimatedEPS: 1.2, reportedEPS: 1.38, currency: "USD", updated: at },
      { fiscalYear: now.getUTCFullYear(), fiscalQuarter: 3, reportDate: add(today, 3 + n), reportTime: "after close", estimatedEPS: 1.45, currency: "USD", updated: at },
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
    for (const date of dates.slice(-35)) {
      const observedAt = `${date}T19:59:00Z`;
      const contracts = [21, 42, 63].flatMap((days) => ["C", "P"].flatMap((right) => [0.9, 1, 1.1].map((m, j) => ({
        occSymbol: `${symbol}-${days}-${right}-${j}`, expiration: add(date, days), right, strike: price * m, impliedVolatility: 0.24 + days / 2000 + Math.sin(dates.indexOf(date) / 5) * 0.025 + (right === "P" ? 0.03 : 0),
        delta: (right === "P" ? -1 : 1) * (right === "P" ? [0.25, 0.5, 0.75][j]! : [0.75, 0.5, 0.25][j]!), quoteAsOf: observedAt, bid: 1.5, ask: 1.7,
      }))));
      put(`sources/data/options-chain/${symbol}/${date}.json`, { asOf: observedAt, underlyingPrice: price, greeksProvenance: { source: "provider" }, contracts });
      if (date === last) {
        const summary = summarizeOptionActivity(contracts.map((r, i) => ({ optionSymbol: r.occSymbol, expiration: r.expiration, side: r.right === "C" ? "call" : "put", strike: r.strike, updated: observedAt, volume: (i + 1) * 40, openInterest: (i + 1) * 130 })));
        put(`cache/options-activity/${symbol}/${date}.json`, { ...summary, observedAt, expiryRange: { from: date, to: add(date, 63) } });
      }
    }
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
  put("cache/crypto/market.json", { at: time, data: { observedAt: at, assets: ["BTC", "ETH"].map((symbol, i) => ({ symbol, spot: { priceUsd: { value: i ? 3200 : 85000, asOf: at, source: "synthetic" }, changes: { d1: { pct: 1.2, asOf: at, source: "synthetic" } } } })), method: "Entirely synthetic demo; not provider observations." } });
  // The first page is built from the same fictional records as the tools, never
  // from a display-only snapshot. Dates roll with demo generation.
  const demoAt = now.toISOString(), demoDay = new Intl.DateTimeFormat('sv-SE', {timeZone}).format(now);
  const weekday = new Date(`${demoDay}T12:00:00Z`).getUTCDay(), week = add(demoDay,-weekday);
  const future = add(demoDay,5), intentAt = new Date(now.getTime()-30*60_000).toISOString();
  const demoLimit = Math.round(marks.get('AAA')!*100)/100;
  const demoOrder = {id:'first-demo-order',createdAt:intentAt,source:'interactive',origin:'owner',model:'Codex / fictional demo',symbol:'AAA',action:'buy',direction:'long',bucket:'active',horizonDays:30,sizePctNav:1.2,entryMax:demoLimit,fillBy:future,
    orderIntent:{kind:'limit',side:'buy',price:demoLimit,currency:'USD',unit:'share',validUntil:demoDay,state:'open',quantity:12,placeAfter:'09:45'},thesis:'Fictional demand improved; buy only at the stated limit.',invalidation:'A close below the fictional sell line.'};
  const existingIdeas=readFileSync(join(dir,'ideas.jsonl'),'utf8');
  put('ideas.jsonl',existingIdeas+JSON.stringify(demoOrder)+'\n');
  const demoPlan = [
    { id: 'first-demo-step', tag: 'owner' as const, title: 'Buy Synthetic AAA', date: demoDay, condition: 'Only at the stated limit', state: 'next' as const, symbol: 'AAA', ideaId: demoOrder.id, sizePctNav: 1.2, cashAfterPct: 18 },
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
  const positions=names.map((symbol,i)=>({symbol,secType:'STK',currency:'USD',quantity:qty[i]!,marketPrice:marks.get(symbol)!,marketValue:qty[i]!*marks.get(symbol)!,avgCost:marks.get(symbol)!*.9,unrealizedPnl:qty[i]!*marks.get(symbol)!*.1}));
  // Use a euro plan instrument to demonstrate a goal without inventing FX.
  const planValue=6200, demoPositions=[...positions,{symbol:'SYNBTC',secType:'STK',currency:'EUR',quantity:100,marketPrice:62,marketValue:planValue,avgCost:55,unrealizedPnl:700},{symbol:`BBB   ${future.replaceAll('-','').slice(2)}P00050000`,secType:'OPT',currency:'USD',quantity:-1,marketPrice:2.5,marketValue:-250,avgCost:3,unrealizedPnl:50,option:{underlying:'BBB',right:'P',strike:50,expiry:future.replaceAll('-',''),multiplier:100}}];
  const demoCash=100000-demoPositions.reduce((sum,p)=>sum+p.marketValue*(p.currency==='EUR'?1:.9),0);
  put(`account-readings/${demoAt.replaceAll(':','-')}.json`,{fetchedAt:demoAt,account:'SYNTHETIC',accounts:1,baseCurrency:'EUR',netLiquidation:100000,totalCash:demoCash,fx:{EUR:1,USD:.9},positions:demoPositions,fills:[],restingOrders:{coverage:'complete',asOf:demoAt,orders:[],note:'Fictional account has no resting orders.'}});
  const demoConfig=JSON.parse(readFileSync(join(dir,'desk.config.json'),'utf8'));
  demoConfig.dailyPage={instruments:Object.fromEntries([...names.map(symbol=>[symbol,{name:`Synthetic ${symbol} Corporation`,kind:'company',currency:'USD'}]),['SYNBTC',{name:'Fictional bitcoin fund',kind:'fund',currency:'EUR'}]])};
  put('desk.config.json',demoConfig);
  const bitcoinBars=Array.from({length:2200},(_,i)=>({date:add(last,i-2199),close:60000*Math.exp(i*.00015+Math.sin(i/53)*.14)}));
  put('market-history/btc.json',{series:{TRADES:bitcoinBars}});
  put('standing-plans.json',[{planId:'fictional-bitcoin-plan',name:'Fictional bitcoin plan',confirmedOn:week,firstWeek:week,instruments:[{symbol:'SYNBTC',currency:'EUR'}],scoreSymbol:'BTC',averageBars:200,rankBars:900,weekStartDay:0,timeZone,weeklyBaseAmount:400,currency:'EUR',goal:{amount:10000,currency:'EUR'},table:[{min:0,max:33,multiplier:1.25},{min:33,max:67,multiplier:0.75},{min:67,max:100.0000001,multiplier:0.25}],doneBand:[95,105]}]);
  put('bet-cards.jsonl',JSON.stringify({status:'computed',symbol:'AAA',timestamp:new Date(now.getTime()-15*60_000).toISOString(),horizon:future,currentPrice:demoLimit,inputs:{position:{kind:'shares',quantity:12},target:demoLimit*1.2,exit:demoLimit*.93},marketOdds:{aboveTargetPct:24,belowExitPct:18,betweenPct:58},scenarios:[{label:'target',price:demoLimit*1.2,proposed:{pnlPctNav:.6},combined:{pnlPctNav:.9}},{label:'exit',price:demoLimit*.93,proposed:{pnlPctNav:-.3},combined:{pnlPctNav:-.5}}],lean:{action:'buy',reason:'Fictional evidence improved at a measured size.'}})+'\n');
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
  put('btc-reading.json',{asOf:last,computedAt:demoAt,closeUsd:85000,temperature:{value:28,zone:'cheap',trainedThrough:add(last,-60),note:'Fictional frozen model reading'},bands:{postedAt:last,source:'https://example.com/fictional-bands',rows:[{name:'Fictional lower band',fromPct:0,toPct:50,lowUsd:60000,highUsd:90000},{name:'Fictional upper band',fromPct:50,toPct:100,lowUsd:90000,highUsd:120000}],floor:{at:add(last,-120),usd:60000},current:'Fictional lower band'}});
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
