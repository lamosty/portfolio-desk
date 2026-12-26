import {expect,test} from 'bun:test';
import {composeFirstPage,todayReturn,bookHeadline,issuerName,marketName,type FirstPageInputs} from '../src/web/first-page';
import {cashPctByCurrency} from '../src/tools/shared';
const NOW='2026-10-22T16:10:00Z',AT='2026-10-22T16:09:30Z';
function fixture():FirstPageInputs {
 return {book:null,chapters:[],plan:[],open:[],labels:[],levels:[],switches:[],ideas:[],openIdeas:{ideas:[]},cards:{cards:[],warnings:[]},
  account:{asOf:AT,source:'ibkr_last_live',baseCurrency:'EUR',cashPct:0,investedPct:100,holdings:[{symbol:'FICX',currency:'USD',quantity:10,weightPct:100}],fillsToday:[]},accountSnapshot:null,
  standingPlans:[],scoreHistory:{},changes:{rows:[],warnings:[]},calendar:[],calendarEvidence:{checkedAt:'2026-10-22',through:'2026-12-31'},performance:null,
  market:{lastSession:'2026-10-21',rows:[],giants:[{symbol:'FICX',label:'Ficx Corp',close:123,vsSma200:12,rvol20:1.7,asOf:'2026-10-01'},{symbol:'FICY',label:'Ficy Inc',close:456,vsSma200:8,rvol20:1.1,asOf:'2026-10-21'}]},
  prices:[{symbol:'FICX',currency:'USD',price:100,changePct:0,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',at:AT,label:'Live',source:'IBKR'},
    {symbol:'QQQ',currency:'USD',price:200,changePct:0,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',at:AT,label:'Live',source:'IBKR'},
    {symbol:'EURUSD=X',currency:'USD',price:1.21,previousClose:1.1,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',at:AT,label:'Live',source:'Yahoo'}],
  histories:{},names:{FICX:'Ficx Corp'},ask:{available:true,turns:[]},observations:{observations:{},warnings:[]},levelState:null,levelStatus:null,priceWatch:{plans:[]},alarmDelivery:null,check:null,refresh:null,errors:[]} as unknown as FirstPageInputs;
}
test('a flat dollar holding and flat QQQ lose euro value when the euro rises',()=>{
 const result=todayReturn(fixture(),NOW);
 expect(result.portfolioPct).toBeCloseTo((1.1/1.21-1)*100,10);
 expect(result.benchmarkPct).toBeCloseTo(result.portfolioPct!,10);
 expect(result.gapPp).toBe(0);expect(result.reason).toBeNull();
 expect(result.fx).toEqual({symbol:'EURUSD=X',current:1.21,asOf:AT,previous:1.1,previousDate:'2026-10-21',today:true});
});
test('fresh prices cannot make Today from an old account reading',()=>{
 const inputs=fixture();inputs.account!.asOf='2026-10-22T15:00:00Z';
 const result=todayReturn(inputs,NOW);
 expect(result.portfolioPct).toBeNull();expect(result.benchmarkPct).toBeNull();expect(result.gapPp).toBeNull();
 expect(result.reason).toContain('fresh account');expect(result.accountFreshness).toMatchObject({state:'old',asOf:'2026-10-22T15:00:00Z'});
 expect(result.freshness).toEqual(result.accountFreshness);
});
test('missing FX or a missing dated baseline never invent euro returns',()=>{
 for(const mutate of [
  (i:FirstPageInputs)=>{i.prices.pop();},
  (i:FirstPageInputs)=>{i.prices[2]!.previousCloseDate='2026-10-20';},
 ]){const inputs=fixture();mutate(inputs);const r=todayReturn(inputs,NOW);expect(r.portfolioPct).toBeNull();expect(r.benchmarkPct).toBeNull();expect(r.reason).toBeTruthy();expect(r.freshness.state).not.toBe('fresh');}
});
test('an old rate today still counts, and yesterday\'s rate stands in with its date instead of dashes',()=>{
 const stale=fixture();stale.prices[2]!.at='2026-10-22T15:00:00Z';
 const old=todayReturn(stale,NOW);
 expect(old.portfolioPct).toBeCloseTo((1.1/1.21-1)*100,10);expect(old.freshness.state).toBe('old');expect(old.note).toBeNull();
 const yesterday=fixture();yesterday.prices[2]!.quoteDay='2026-10-21';
 const r=todayReturn(yesterday,NOW);
 expect(r.portfolioPct).toBeCloseTo(0,10);expect(r.benchmarkPct).toBeCloseTo(0,10);expect(r.reason).toBeNull();
 expect(r.fx).toMatchObject({current:1.21,previous:1.21,previousDate:'2026-10-21',today:false});
 expect(r.note).toBe("Euro rate from 21 Oct; today's move in the euro is not counted yet.");
});
test('the tape and Today show the same euro reading, the newest one',()=>{
 const inputs=fixture();inputs.prices[2]={symbol:'EURUSD=X',currency:'USD',price:1.2,at:'2026-10-20',source:'Yahoo',label:'Snapshot'} as never;
 inputs.prices.push({symbol:'EURUSD',currency:'USD',price:1.19,at:'2026-10-21T20:00:00.000Z',source:'Saved close',label:'Snapshot'} as never);
 const page=composeFirstPage(inputs,NOW),today=todayReturn(inputs,NOW),euro=page.tape.rows.find(r=>r.symbol==='EURUSD')!;
 expect(today.fx).toMatchObject({symbol:'EURUSD',current:1.19,today:false});expect(euro.level).toBe(1.19);expect(euro.asOf).toBe('2026-10-21T20:00:00.000Z');
});
test('without a quote today a holding takes the broker mark against its dated close; small leftovers are named',()=>{
 const inputs=fixture(),h=inputs.account!.holdings;
 (inputs.account as {markAsOf?:string}).markAsOf=AT;
 h[0]={symbol:'ZZZA',currency:'EUR',quantity:1,weightPct:96,last:102,dailyHistory:{closingPrice:{date:'2026-10-21',price:100,currency:'EUR'}}} as never;
 h.push({symbol:'FICZ  261030P00030000',currency:'USD',quantity:-1,weightPct:-1,last:0.4,option:{underlying:'FICZ',right:'P',strike:30,expiry:'20261030',multiplier:100}} as never,
  {symbol:'ZZZB',currency:'EUR',quantity:1,weightPct:3,last:10} as never,{symbol:'ZEVY',currency:'USD',quantity:1,weightPct:0,last:0} as never);
 const r=todayReturn(inputs,NOW);
 // Today's weights over their factors give yesterday's values; the 2 points no line covers stand still.
 expect(r.portfolioPct).toBeCloseTo((100/(96/1.02-1*1.21/1.1+3+2)-1)*100,10);expect(r.reason).toBeNull();
 expect(r.note).toBe("Leaves out ZZZB and 1 option (4.0% of your portfolio), counted at yesterday's price.");
 expect(r.priceFreshness.state).toBe('fresh');
 h[2]!.weightPct=6;expect(todayReturn(inputs,NOW).portfolioReason).toBe('Today\'s prices are missing for ZZZB and 1 option (7.0% of your portfolio).');
 (inputs.account as {markAsOf?:string}).markAsOf='2026-10-21';h[2]!.weightPct=3;
 expect(todayReturn(inputs,NOW).portfolioReason).toContain('Today\'s prices are missing for ZZZA');
});
test('dated saved FX closes work, EUR holdings need no dollar move, and dollar cash is converted',()=>{
 const inputs=fixture();delete inputs.prices[2]!.previousCloseDate;
 inputs.histories.EURUSD=[{date:'2026-10-21',close:1.1}];
 expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo(-9.0909090909,8);
 inputs.account!.holdings[0]!.currency='EUR';inputs.prices[0]!.currency='EUR';inputs.prices[0]!.changePct=2;
 expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo(2,10);
 inputs.account!.baseCurrency='USD';inputs.account!.cashPct=50;inputs.account!.holdings[0]!.weightPct=50;
 expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo((100/(50/1.02+50*1.21/1.1)-1)*100,10);
});
test('Today is the account against its value at yesterday\'s close, not today\'s weights times the moves',()=>{
 const inputs=fixture();inputs.prices[2]!.previousClose=1.21;
 inputs.account!.holdings=[{symbol:'FICX',currency:'EUR',quantity:1,weightPct:60},{symbol:'FICY',currency:'EUR',quantity:1,weightPct:40}] as never;
 inputs.prices[0]={...inputs.prices[0]!,currency:'EUR',changePct:50};inputs.prices.push({...inputs.prices[0]!,symbol:'FICY',changePct:-50});
 // Yesterday the two were worth 40 and 80, so the account fell by a sixth; weights times moves would say +10%.
 expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo((100/120-1)*100,10);
});
test('dollar cash in a euro account moves with the euro, and cash in another currency is named',()=>{
 const inputs=fixture();inputs.account!.holdings[0]!.currency='EUR';inputs.prices[0]!.currency='EUR';inputs.account!.holdings[0]!.weightPct=90;
 inputs.account!.cashPct=10;expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo(0,10);
 inputs.account!.cashPctByCurrency={USD:10,EUR:0};
 // Ten points of dollars were worth eleven yesterday when the euro rose from 1.10 to 1.21 dollars.
 expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo((100/101-1)*100,10);
 inputs.account!.cashPctByCurrency={USD:9.98,GBP:0.02};expect(todayReturn(inputs,NOW).portfolioReason).toBeNull();
 inputs.account!.cashPctByCurrency={USD:5,GBP:5};expect(todayReturn(inputs,NOW).portfolioReason).toBe('Today\'s cash in GBP cannot be converted to euros.');
});
test('each currency\'s cash is its share of the account in the base currency, or nothing when a rate is missing',()=>{
 expect(cashPctByCurrency({baseCurrency:'EUR',fx:{EUR:1,USD:0.9},cashByCurrency:{EUR:-10,USD:200}},1000)).toEqual({EUR:-1,USD:18});
 expect(cashPctByCurrency({baseCurrency:'EUR',fx:{EUR:1},cashByCurrency:{USD:200}},1000)).toBeUndefined();
 expect(cashPctByCurrency({baseCurrency:'EUR',fx:{EUR:1},cashByCurrency:{}},1000)).toBeUndefined();
 expect(cashPctByCurrency({baseCurrency:'EUR',fx:{EUR:1},cashByCurrency:{EUR:5}},0)).toBeUndefined();
});
test('yesterday\'s euro rate is the broker\'s own close first, then the quote\'s previous close, then a saved close',()=>{
 const inputs=fixture();inputs.prices[2]!.previousClose=1.15;
 inputs.histories['EURUSD=X']=[{date:'2026-10-21',close:1.18}];inputs.euroCloses=[{date:'2026-10-20',close:1.3},{date:'2026-10-21',close:1.1}];
 expect(todayReturn(inputs,NOW).fx!.previous).toBe(1.1);expect(todayReturn(inputs,NOW).portfolioPct).toBeCloseTo((1.1/1.21-1)*100,10);
 inputs.euroCloses=[{date:'2026-10-20',close:1.3}];expect(todayReturn(inputs,NOW).fx!.previous).toBe(1.15);
 delete inputs.prices[2]!.previousCloseDate;expect(todayReturn(inputs,NOW).fx!.previous).toBe(1.18);
});
test('unknown holding prices/weights/currencies and cash conversion leave an explicit reason',()=>{
 for(const mutate of [
  (i:FirstPageInputs)=>{i.account!.holdings[0]!.weightPct=null;},
  (i:FirstPageInputs)=>{i.prices[0]!.quoteDay='2026-10-21';},
  (i:FirstPageInputs)=>{i.account!.holdings[0]!.currency='GBP';},
  (i:FirstPageInputs)=>{i.account!.baseCurrency='GBP';},
  (i:FirstPageInputs)=>{i.account!.baseCurrency='USD';i.account!.cashPct=undefined;},
 ]){const inputs=fixture();mutate(inputs);const r=todayReturn(inputs,NOW);expect(r.portfolioPct).toBeNull();expect(r.portfolioReason).toBeTruthy();expect(r.benchmarkPct).not.toBeNull();}
});
test('the holdings table takes today\'s move from the same rule as the You row, never yesterday\'s',()=>{
 const inputs=fixture();(inputs.account as {markAsOf?:string}).markAsOf=AT;
 inputs.account!.holdings.push({symbol:'ZZZA',currency:'EUR',quantity:1,weightPct:0,last:99,dailyHistory:{closingPrice:{date:'2026-10-21',price:100,currency:'EUR'}}} as never,{symbol:'ZZZB',currency:'EUR',quantity:1,weightPct:0,last:10} as never);
 inputs.prices.push({symbol:'ZZZB',currency:'EUR',price:10,changePct:0.7,at:'2026-10-21T20:00:00.000Z',source:'Saved close',label:'Snapshot'} as never);
 const rows=composeFirstPage(inputs,NOW).holdings;
 const localFund=rows.find(r=>r.symbol==='ZZZA')!;expect(localFund.todayPct!).toBeCloseTo(-1,10);expect(localFund).toMatchObject({price:99,priceAt:AT});
 expect(rows.find(r=>r.symbol==='ZZZB')!.todayPct).toBeNull();
 expect(rows.find(r=>r.symbol==='FICX')!.todayPct).toBe(0);
});
test('composed giants preserve Market names, join exact holdings and date every reading',()=>{
 const inputs=fixture(),page=composeFirstPage(inputs,NOW),held=page.giants[0]!,other=page.giants[1]!;
 expect(held).toMatchObject({symbol:'FICX',close:123,vsSma200:12,rvol20:1.7,weightPct:100,weightAsOf:AT,freshness:{state:'old',asOf:'2026-10-01'},weightFreshness:{state:'fresh',asOf:AT}});
 expect(other.weightPct).toBe(0);expect(page.ages.giants).toMatchObject({state:'old',asOf:'2026-10-01'});
 expect('price' in held).toBe(false);expect('vs200dPct' in held).toBe(false);expect('volumeRatio' in held).toBe(false);
 inputs.account=null;expect(composeFirstPage(inputs,NOW).giants[0]!.weightPct).toBeNull();
});
test('cash keeps total and free-after-puts apart, and on target follows the Book\'s free-cash measure',()=>{
 const inputs=fixture();inputs.account!.cashPct=20;
 inputs.plan=[{id:'a',title:'A',date:'2026-10-29',sizePctNav:5,condition:'',state:'gate'},{id:'b',title:'B',date:'2026-11-06',sizePctNav:3,cashAfterPct:11,cashMaxPct:14,condition:'',state:'gate'},{id:'c',title:'C',date:'2026-10-20',sizePctNav:4,condition:'',state:'done'}] as never;
 const cash=composeFirstPage(inputs,NOW).cash;
 expect(cash).toMatchObject({cashPct:20,behindPutsPct:0,freePct:20,afterStepsPct:12,afterStepsFreePct:12,plannedCashPct:11});
 expect(cash.text).toBe("Free cash 20.0% after puts, at most 14% by 6 Nov.");
 expect(cash.afterText).toBe("After the open steps, total cash 12.0%, 12.0% of it free after puts.");
 inputs.account!.cashPct=8;expect(composeFirstPage(inputs,NOW).cash.text).toStartWith('On target: free cash 8.0% after puts');
});

test("the Book view, issuer names and market symbols read as plain words", () => {
  expect(bookHeadline("**Steady for now; two reports decide.** The index fund slipped. [Review](https://example.test/r).")).toBe("Steady for now; two reports decide.");
  expect(bookHeadline("Hold the core and wait for [results](https://example.test/x) with `cash`.")).toBe("Hold the core and wait for results with cash.");
  expect(bookHeadline(null)).toBeNull();
  expect(issuerName("FICTG INC.")).toBe("Fictg"); expect(issuerName("FICTC")).toBe("FICTC"); expect(issuerName("Ficz Platforms, Inc.")).toBe("Ficz Platforms, Inc.");
  expect(marketName("NQ=F")).toBe("Nasdaq futures"); expect(marketName("ETH-USD")).toBe("Ether"); expect(marketName("FICX")).toBeNull();
});

// 22 Oct closes at 20:00 UTC; at 21:30 UTC the day is over in New York and after hours is trading.
const EVE='2026-10-22T21:30:00Z',EVE_AT='2026-10-22T21:29:30Z',BELL='2026-10-22T20:00:00.000Z';
function evening() {
 const inputs=fixture();inputs.account!.asOf=EVE_AT;
 const close=(symbol:string,changePct:number)=>({symbol,currency:'USD',price:100,previousClose:100/(1+changePct/100),changePct,sessionClose:'2026-10-22',quoteDay:'2026-10-22',at:BELL,observedAt:'2026-10-22T20:01:00Z',source:'MarketData',label:'Snapshot'});
 // FICX trades 4% down after hours; QQQ stands at its regular close.
 inputs.prices=[{symbol:'FICX',currency:'USD',price:96,changePct:-4,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',at:EVE_AT,label:'Live',source:'IBKR'},close('QQQ',0),
  {symbol:'EURUSD=X',currency:'USD',price:1.21,previousClose:1.1,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',at:EVE_AT,label:'Live',source:'Yahoo'}] as never;
 return {inputs,close};
}
test('after the US close a US holding counts at its regular close, not an after-hours trade',()=>{
 const dollar=1.1/1.21;
 // Today's settled saved close wins.
 const bar=evening().inputs;bar.histories.FICX=[{date:'2026-10-21',close:100},{date:'2026-10-22',close:110}];
 const fromBar=todayReturn(bar,EVE);
 expect(fromBar.portfolioPct).toBeCloseTo((1.1*dollar-1)*100,10);expect(fromBar.note).toBeNull();expect(fromBar.reason).toBeNull();
 // Before the saved close, the regular-session close read after the bell.
 const {inputs:read,close}=evening();read.prices[0]=close('FICX',5) as never;
 expect(todayReturn(read,EVE).portfolioPct).toBeCloseTo((1.05*dollar-1)*100,10);expect(todayReturn(read,EVE).note).toBeNull();
 // A saved close from another day is no close for today.
 const old=evening().inputs;old.histories.FICX=[{date:'2026-10-20',close:100},{date:'2026-10-21',close:110}];
 expect(todayReturn(old,EVE).portfolioPct).toBeCloseTo((0.96*dollar-1)*100,10);
 // With neither, the after-hours price still counts, and the page says so.
 const late=todayReturn(evening().inputs,EVE);
 expect(late.portfolioPct).toBeCloseTo((0.96*dollar-1)*100,10);
 expect(late.note).toBe("Counts Ficx Corp (100.0% of your portfolio) at after-hours prices; today's close is not saved yet.");
 // During the session nothing changes: the live quote is today's move, with no note.
 const day=fixture();day.histories.FICX=[{date:'2026-10-21',close:100},{date:'2026-10-22',close:110}];day.prices[0]!.changePct=-4;
 expect(todayReturn(day,NOW).portfolioPct).toBeCloseTo((0.96*dollar-1)*100,10);expect(todayReturn(day,NOW).note).toBeNull();
});
test('after the US close a European fund at the broker\'s evening mark is named',()=>{
 const inputs=evening().inputs,h=inputs.account!.holdings;
 inputs.histories.FICX=[{date:'2026-10-21',close:100},{date:'2026-10-22',close:110}];
 h[0]!.weightPct=60;
 h.push({symbol:'ZZZA',currency:'EUR',quantity:1,weightPct:40,last:102,markAsOf:EVE_AT,dailyHistory:{closingPrice:{date:'2026-10-21',price:100,currency:'EUR'}}} as never);
 const r=todayReturn(inputs,EVE);
 expect(r.portfolioPct).toBeCloseTo((100/(60/(1.1*1.1/1.21)+40/1.02)-1)*100,10);
 expect(r.note).toBe("Counts ZZZA (40.0% of your portfolio) at after-hours prices; today's close is not saved yet.");
 const row=composeFirstPage(inputs,EVE).holdings.find(x=>x.symbol==='FICX')!;
 expect(row.todayPct).toBeCloseTo(10,10);expect(row.price).toBe(110);expect(row.priceAt).toBe(BELL);
});

test("a percentage alarm says how far under the last close it fires", () => {
  const inputs = fixture(); inputs.levels = [{ symbol: "NQ=F", op: "dropPct", level: 4, basis: "touch", note: "" }];
  const line = composeFirstPage(inputs, NOW).lines.find(l => l.symbol === "NQ=F");
  expect(line?.lineText).toBe("alarm 4% under the last close (touch)");
});
