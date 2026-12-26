import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
// @ts-expect-error Pure browser renderer has no build step.
import { renderNow, renderPortfolio, renderCompany, betCardView } from "../web/js/site-view.js";

test("the current call renders unavailable source evidence explicitly", () => {
  const html = String(renderNow({ holdings: [], account: {}, call: { unavailable: true, reason: "The current desk view is unavailable." } }));
  expect(html).toContain("The current desk view is unavailable.");
  expect(html).not.toContain("will appear once");
});

test("new site renders optional-field-free snapshots and keeps system machinery off Now", () => {
  const snapshot = { holdings: [], account: {}, plan: {}, switches: {}, changes: {} };
  const now = String(renderNow(snapshot)), portfolio = String(renderPortfolio(snapshot));
  for (const title of ["The call", "You against the Nasdaq 100", "Your holdings today", "Closest watches", "Coming up"]) expect(now).toContain(title);
  for (const text of ["Holdings", "Sold puts", "Where your money is exposed"]) expect(portfolio).toContain(text);
  expect(now).not.toMatch(/NaN|undefined|system status|budgets|job health/i);
  expect(String(renderCompany({ symbol: "AAA", watches: [] }))).not.toMatch(/NaN|undefined/);
});

test("market odds and desk judgment are distinct and neither invents an owner choice", () => {
  const card = { symbol: "AAA", marketOdds: { belowExitPct: 20, betweenPct: 50, aboveTargetPct: 30 }, lean: { action: "dont-buy", reason: "Wait for earnings." }, riskLevel: 2 };
  const result = String(betCardView(card));
  expect(result).toContain("The market's odds");
  expect(result).toContain("Desk's lean");
  expect(result).not.toMatch(/You bought|You skipped|Owner agreed/i);
  expect(result).not.toContain("You said:");
  expect(result).not.toContain('class="choice"');
  expect(String(betCardView({ ...card, ownerChoice: { choice: "bought" } }))).not.toContain("You said:");
  expect(String(betCardView({ symbol: "AAA" }))).not.toContain("Desk's lean");
});

test("a card that gains when the price falls lays its odds bar out from low prices to high", () => {
  const inputs = { target: 80, exit: 120, position: { kind: "long_put" } };
  const down = String(betCardView({ symbol: "AAA", direction: "down", inputs, marketOdds: { belowTargetPct: 30, betweenPct: 50, aboveExitPct: 20 } }));
  expect(down).toMatch(/class="hi" style="width:30%".*class="mi" style="width:50%".*class="lo" style="width:20%"/s);
  expect(down).toMatch(/Below 80\.00.*In between.*Above 120\.00/s);
  const up = String(betCardView({ symbol: "AAA", inputs: { target: 120, exit: 80, position: { kind: "shares" } }, marketOdds: { belowExitPct: 20, betweenPct: 50, aboveTargetPct: 30 } }));
  expect(up).toMatch(/class="lo" style="width:20%".*class="mi" style="width:50%".*class="hi" style="width:30%"/s);
  expect(up).toMatch(/Below 80\.00.*In between.*Above 120\.00/s);
});

test("all runtime prose is escaped in server-shared renderers", () => {
  const text = String(renderCompany({ symbol: '<img src=x onerror="alert(1)">', watches: [] }));
  expect(text).not.toContain("<img");
  expect(text).toContain("&lt;img");
});

test("PWA stores only an explicit public asset allowlist", async () => {
  const sw = await Bun.file(new URL('../web/sw.js', import.meta.url)).text();
  expect(sw).toContain("if(!ASSETS.includes(url.pathname))return");
  expect(sw).toContain("!r.redirected");
  expect(sw).not.toContain("cache.put('/api");
  const manifest = await Bun.file(new URL('../web/manifest.webmanifest', import.meta.url)).json();
  expect(manifest.start_url).toBe('/#now');
  expect(manifest.display).toBe('standalone');
});

test("new route and first-paint HTTP integration remains cache-only", async () => {
  const child = Bun.spawn([process.execPath, 'run', 'test/fixtures/site-pages-probe.ts'], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe('');
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ html: true, api: true, routes: true, readOnly: true, xss: true, external: 0 });
});

test("optional switch and legacy verdict blocks disappear; house view is bounded and Markdown is rendered", () => {
  const result=String(renderNow({holdings:[],account:{},call:{now:'**A short house call.** The first reason. The second reason. A third reason that should stay in the Book.'}}));
  expect(result).toContain('A short house call.');
  expect(result).toContain('The second reason.');
  expect(result).not.toContain('A third reason');
  expect(result).not.toContain('**');
  expect(result).not.toContain('The market switch');
  expect(result).toContain('Read the house view');
});

test("change windows keep both ends of the Berlin clock-change day", async () => {
  // @ts-expect-error Pure browser time helper.
  const {changeWindow}=await import('../web/js/site-time.js');
  expect(changeWindow('morning',null,Date.parse('2026-10-25T12:00:00Z'),'Europe/Berlin')).toBe('2026-10-24T22:00:00.000Z');
  expect(changeWindow('yesterday',null,Date.parse('2026-10-26T12:00:00Z'),'Europe/Berlin')).toBe('2026-10-24T22:00:00.000Z');
});

test("calendar merge deduplicates steps and preserves estimated and issuer timing evidence", async () => {
  const {mergeCalendar}=await import('../src/web/calendar');
  const step={id:'synthetic',title:'Review the next step',date:'2026-10-28',condition:'After results',state:'waiting' as const};
  const rows=mergeCalendar([step,step],[{symbol:'AAA',name:'Synthetic Alpha',date:'2026-10-29',confirmed:false,issuerTime:'16:00',issuerTimeZone:'CET'}],Date.parse('2026-10-22T12:00:00Z'));
  expect(rows.filter(r=>r.title===step.title)).toHaveLength(1);
  expect(rows.find(r=>r.kind==='company')).toMatchObject({estimated:true,timing:'16:00 · CET'});
  const fed=rows.find(r=>r.title==='Federal Reserve decision');
  expect(fed?.at).toBe('2026-10-28T18:00:00.000Z');
  expect(rows.filter(r=>r.title.includes('changes clocks'))).toHaveLength(2);
});

test("trading record renders counts, dated sales and fixed checkpoints without hindsight, with money hidden by default", () => {
  const sales = Array.from({length:10}, (_,i) => ({symbol:'AAA',name:'Synthetic Alpha',date:`2026-10-${String(20-i).padStart(2,'0')}`,
    soldPrice:100,currentPrice:110,priceAsOf:'2026-10-21',changePct:10,after20:{changePct:5},after60:{status:'pending'}}));
  const current={higher:7,lower:2,flat:1,observed:10,missing:0,sizeWeightedAvgChangePct:3.8};
  const result=String(renderPortfolio({holdings:[],tradingRecord:{since:'2026-07-25',through:'2026-10-22',
    outcomes:{closedLots:10,winRatePct:60,avgWinningPct:10,avgLosingPct:-5,medianHoldingDays:12},quickRoundTrips:{count:2},buysAfterRun:{count:3},
    saleFollowThrough:{current,after20:current,after60:{observed:0,missing:10}},sales,
    hindsightBestClose60:{count:99,rows:[{risePct:999}]},soldEarly:{count:99},coverage:{statementThrough:'2026-10-21',statementEndsBeforeWindow:true},baseCurrency:'EUR',
    realizedBySymbol:[{symbol:'AAA',name:'Synthetic Alpha',reportedRealizedPctNav:-1.2,reportedRealizedBase:-1200,complete:false}]}}));
  for(const text of ['Your trading record','10 closed trades','25 Jul 2026','60.0%','12 days','2</strong> quick in-and-outs','3</strong> buys after a run',
    '7</strong> sales that later rose','7 higher','2 lower','+3.8%','Show all (10 sales)','20:',
    'Where your result came from','Show money amounts (EUR)','Incomplete statement result']) expect(result).toContain(text);
  expect(result.indexOf('Holdings')).toBeLessThan(result.indexOf('Your trading record'));
  expect(result).toContain('class="num sale-cost"');
  expect(result).not.toContain('60:');
  expect(result).toContain('class="result-money num down"');
  expect(result).not.toMatch(/hindsight|999|speculative|NaN|undefined|NAV/);
  expect(result).not.toContain('class="show-result-money" checked');
  expect(result.match(/<details class="all-sales">/)?.length).toBe(1);
  expect((result.split('<details class="all-sales">')[0]!.match(/20:/g)??[]).length).toBe(8);
});

test("missing, empty and partial trading records stay readable and escape company text", () => {
  for(const tradingRecord of [undefined,{unavailable:true},{outcomes:{closedLots:0},sales:[]},
    {outcomes:{closedLots:1},sales:[{symbol:'<script>',date:'bad'}],coverage:{lotBasisMissing:1}}]) {
    const result=String(renderPortfolio({holdings:[],tradingRecord}));
    expect(result).toContain('Your trading record');
    expect(result).not.toMatch(/NaN|undefined|<script>|NAV/);
  }
  expect(String(renderPortfolio({holdings:[],tradingRecord:{outcomes:{closedLots:0}}}))).toContain('No closed trades are recorded');
  expect(String(renderPortfolio({holdings:[],tradingRecord:{sales:[{symbol:'AAA'}],coverage:{lotBasisMissing:1}}}))).toContain('missing costs');
});


test("sale comparisons explain the owner's result and use green for helped sales, amber for missed gains", () => {
  for (const [change,meaning,tone] of [[-1.72,'1.7% lower on average: your selling helped.','sale-helped'],[2.6,'2.6% higher on average: selling cost you gains.','sale-cost'],[0,'unchanged on average.','']] as const) {
    const result=String(renderPortfolio({holdings:[],tradingRecord:{sales:[{symbol:'AAA',changePct:change}],saleFollowThrough:{current:{sizeWeightedAvgChangePct:change,higher:1,lower:2}}}}));
    expect(result).toContain(meaning);
    expect(result.indexOf(meaning)).toBeLessThan(result.indexOf('Your sales'));
    expect(result).toContain(`class="num ${tone}"`);
    expect(result).not.toMatch(/class="num (?:up|down)"/);
  }
  const unknown=String(renderPortfolio({holdings:[],tradingRecord:{sales:[{symbol:'AAA'}]}}));
  expect(unknown).toContain('not enough saved price data');
  expect(unknown).not.toMatch(/your selling helped|selling cost you gains/);
});

test("sale dates move to the header, absent checkpoints disappear, and methods start collapsed", () => {
  const sales=[{symbol:'AAA',currentPrice:110,priceAsOf:'2026-10-21',after20:{status:'pending'},after60:{status:'pending'}},
    {symbol:'BBB',currentPrice:80,priceAsOf:'2026-10-21',after20:{changePct:-2},after60:{status:'pending'}}];
  const result=String(renderPortfolio({holdings:[],tradingRecord:{sales}}));
  expect((result.match(/class="sub price-date"/g)??[]).length).toBe(1);
  expect(result).toContain(`Today's price<div class="sub price-date">21 Oct</div>`);
  expect(result).toContain('aria-label="110.00, close on 21 Oct 2026"');
  expect((result.match(/class="checkpoint sub"/g)??[]).length).toBe(1);
  expect(result).not.toContain('60:');
  expect(result).toContain('20: <span class="sale-helped">−2.0%</span>');
  expect(result).toContain('<details class="trading-method mt12"><summary class="more">How this is counted</summary>');
  const [visible,method]=result.split('<details class="trading-method mt12">');
  expect(visible).not.toContain('One trade per company');
  expect(visible).not.toContain('Compared with the latest saved closing price');
  expect(method).toContain('One trade per company');
  expect(method).toContain('Compared with the latest saved closing price');
  expect(method).not.toMatch(/<details[^>]* open/);
  const mixed=String(renderPortfolio({holdings:[],tradingRecord:{sales:[sales[0],{...sales[1],priceAsOf:'2026-10-19'}]}}));
  expect(mixed).toContain('19 Oct–21 Oct');
});

test('the Portfolio page shows the account value in money with when it was read', () => {
  const live=String(renderPortfolio({holdings:[],account:{source:'ibkr_live',navBase:123456,baseCurrency:'EUR',asOf:'2026-10-27T21:42:00Z'},
    performance:{todayPct:1.2,todayChange:{amount:1468,currency:'EUR',date:'2026-10-26'}}}));
  expect(live).toContain('€123,456');expect(live).toContain('Live ');expect(live).toContain('+€1,468 on 26 Oct');
  const saved=String(renderPortfolio({holdings:[],account:{source:'ibkr_last_live',navBase:123456,baseCurrency:'EUR',asOf:'2026-10-27T21:42:00Z'},performance:{todayChange:{amount:-560,currency:'EUR',date:'2026-10-26'}}}));
  expect(saved).toContain('Last live reading ');expect(saved).toContain('−€560 on 26 Oct');
  const statement=String(renderPortfolio({holdings:[],account:{source:'flex_eod',navBase:98765.4,baseCurrency:'EUR',asOf:'2026-10-23'}}));
  expect(statement).toContain('€98,765');expect(statement).toContain('Statement 23 Oct');
  expect(String(renderPortfolio({holdings:[],account:{unavailable:'IBKR down'}}))).not.toContain('€');
});
