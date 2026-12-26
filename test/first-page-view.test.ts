import {afterEach,beforeEach,expect,setSystemTime,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {config,deskTimeZone} from '../src/config';
import {marketClock} from '../src/web/snapshot';
import {composeFirstPage,type FirstPageInputs} from '../src/web/first-page';
// @ts-expect-error No-build browser renderer; renderFirstPage is pure and server-safe.
const {renderFirstPage,acceptFirstRead,firstReadAge,mountFirstPage}=await import('../web/js/first.js');
let savedTimeZone:string|undefined;
beforeEach(()=>{savedTimeZone=config().timeZone;config().timeZone='Europe/Berlin';});
afterEach(()=>{config().timeZone=savedTimeZone;});

// freshUntil: the instant the composer's rule first calls this evidence old (absent: no deadline given).
const fresh=(asOf:string,text=`as of ${asOf}`,freshUntil?:string|null)=>({state:'fresh',asOf,text,...(freshUntil===undefined?{}:{freshUntil})});
const old=(asOf:string,text:string)=>({state:'old',asOf,text});
const closes=(n:number,start:number)=>Array.from({length:n},(_,i)=>({date:`2026-10-${String(i+1).padStart(2,'0')}`,close:start+i}));
const status=(state:string,text:string)=>({state,text,visible:true,filledQuantity:0,at:null});
test('breadth Williams context renders both funds, one fund, no funds and old readings',()=>{
  const d:any=day();
  d.breadth={...d.breadth,pctAbove50d:50,williamsR14w:{line:'Context "only" <test>',freshness:old('2026-10-20','old close'),funds:[{symbol:'QQQ',value:-82},{symbol:'SPY',value:-76}]}};
  let page=String(renderFirstPage(d));
  expect(page).toContain('14-week %R: Nasdaq 100 <span class="num first-old">−82</span>, S&amp;P 500 <span class="num first-old">−76</span> (context)');
  expect(page).toContain('title="Context &quot;only&quot; &lt;test&gt;"');
  expect(page.indexOf('first-breadth-wr')).toBeGreaterThan(page.indexOf('first-breadth-highs'));
  d.breadth.williamsR14w.funds[0].value=null; page=String(renderFirstPage(d));
  expect(page).toContain('14-week %R: S&amp;P 500'); expect(page).not.toContain('14-week %R: Nasdaq');
  d.breadth.williamsR14w.funds[1].value=null; expect(String(renderFirstPage(d))).not.toContain('first-breadth-wr');
});
// An explicit composer-shaped day: one order of each kind of state, a fund and a real tape row.
function day({stale=false}={}) {
  // In session the account lasts 10 minutes, a line's price 5, an agreement check 30; saved closes
  // last until the next session settles at 17:00 New York.
  const account=stale?old('2026-10-22T12:02:00Z','as of 22 Oct 14:02'):fresh('2026-10-22T14:02:00Z','as of 16:02','2026-10-22T14:12:00Z');
  const order=(o:any)=>({action:'buy',structure:null,option:false,legs:null,expiry:null,unit:'share',quantityText:String(o.quantity),placeAfterText:null,placeAfterTitle:null,validText:'good today',plan:null,freshness:account,currency:'USD',statusText:o.status.text,lean:o.odds.lean,...o});
  return {
    at:'2026-10-22T14:05:00Z',date:'2026-10-22',clock:{timeZone:'Europe/Berlin'},
    agreement:{checkedAt:'2026-10-22T13:50:00Z',result:'failed',freshness:fresh('2026-10-22T13:50:00Z',undefined,'2026-10-22T14:20:00Z'),text:'Disagrees with your agreements and account on 2 items',disagreements:[
      {id:'d1',rowId:'order:ficx',message:'Book says next, account shows bought'},{id:'d2',rowId:'line:FICZ',message:'Line differs from the Book'}]},
    account:{asOf:account.asOf,source:'ibkr',freshness:account,text:'Account: live IBKR 16:02'},
    waiting:[{id:'q1',rowId:'open:q1',question:'Keep <script>alert(1)</script> the line?',options:['Keep','Sell'],asked:'2026-10-22',by:'2026-10-23',status:{state:'open',visible:true,text:'Waiting on you'},statusText:'Waiting on you',canAnswer:true}],
    ordersFreshness:account,
    orders:[
      order({id:'ficx',rowId:'order:ficx',symbol:'FICX',name:'Ficx Corp',side:'buy',quantity:40,limit:75,
        status:stale?status('bought','Not checked since 22 Oct · broker not connected'):status('bought','Bought'),
        odds:{available:true,text:'as of 15:40',freshness:fresh('2026-10-22T13:40:00Z'),target:85,exit:70,aboveTargetPct:24,belowExitPct:18,targetPnlPct:.6,exitPnlPct:-.4,lean:{action:'buy',reason:'Pullback'}}}),
      order({id:'ficy',rowId:'order:ficy',symbol:'FICY',name:'Ficy Inc',side:'buy',quantity:15,limit:120,status:status('waiting','Waits: results'),
        odds:{available:false,freshness:old('2026-10-19','from 19 Oct'),text:'Odds from 19 Oct are out of date; ask for fresh odds',lean:null}}),
    ],
    bitcoin:{week:'2026-10-19',weekEnd:'2026-10-25',scheduledPct:0.8,status:'bought',statusText:'Bought',score:44,multiplier:0.75,progressPct:35,goalAmount:50000,goalCurrency:'EUR',
      freshness:fresh('2026-10-21'),purchaseFreshness:fresh('2026-10-22'),bands:[{min:33,max:67,multiplier:0.75}],history:[],reading:null},
    cash:{cashPct:30,investedPct:70,behindPutsPct:12,freePct:18,targetPct:15,targetDate:'2026-11-13',freshness:account,note:'as of 16:02',text:'free cash 18.0%, at most 15% by Fri 13 Nov'},
    lines:[{rowId:'line:FICZ',symbol:'FICZ',name:'Ficz Labs',lineText:'sell below 18.00 at the close',distancePct:2.5,note:'Exit on a close below',telegram:false,state:'armed',stateText:'Armed',freshness:fresh('2026-10-22T14:04:00Z',undefined,'2026-10-22T14:09:00Z')}],
    changes:{view:'A quiet week for the sample.',viewDate:'2026-10-20',freshness:fresh('2026-10-20'),rows:[{id:'c1',at:'2026-10-22T05:55:00Z',kind:'note',reference:'n 1',headline:'Ficz Labs fell',verdict:'needs-you'}]},
    calendar:{checkedAt:'2026-10-20',freshness:fresh('2026-10-20'),rows:[{rowId:'cal:1',date:'2026-10-27',timing:'after the close',title:'Ficx Corp results',kind:'company',symbol:'FICX',estimated:true}]},
    returns:{currency:'EUR',through:'2026-10-21',freshness:fresh('2026-10-21'),history:[],windows:[{key:'today',label:'Today',portfolioPct:.4,benchmarkPct:null,gapPp:null}]},
    holdings:[{rowId:'holding:FICX:0',symbol:'FICX',name:'Ficx Corp',currency:'USD',weightPct:5,todayPct:.5,unrealizedPct:20,label:'core',closes60:closes(60,100),nearestLineText:'buy 75 · 2.0%',oneYearText:'from 19 Feb',daysToOneYear:120,priceFreshness:fresh('2026-10-22T14:04:00Z')}],
    tape:{freshness:fresh('2026-10-21'),note:'overnight move: not yet available',rows:[
      {symbol:'QQQ',name:'Nasdaq 100',level:null,levelText:'fund',chg1d:1.1,chg20d:.6,closes30:closes(30,500),freshness:fresh('2026-10-21')},
      {symbol:'XLK',name:'Tech',level:null,levelText:'fund',chg1d:1.4,chg20d:.8,closes30:closes(30,250),freshness:fresh('2026-10-21')},
      {symbol:'BTC',name:'Bitcoin',level:104380,levelText:'104380',chg1d:1.9,chg20d:1.2,closes30:closes(30,100000),freshness:fresh('2026-10-21')}]},
    breadth:{pctAbove50d:31,stocks:1243,latest:{newHighs252d:12,newLows252d:40,highLowDenominator:1243},history:[],freshness:fresh('2026-10-21')},
    giants:[],switches:[],errors:[],ages:{orders:account,lines:fresh('2026-10-22T14:04:00Z',undefined,'2026-10-22T14:09:00Z'),holdings:account},
  };
}

test('configured New York time reaches the browser clock and keeps the reading on its local day',()=>{
  config().timeZone='America/New_York';
  const at='2026-10-23T00:05:00Z',now=Date.parse('2026-10-23T00:10:00Z');
  expect(deskTimeZone()).toBe('America/New_York');
  const data={...day(),at,clock:marketClock(at)};
  expect(data.clock.timeZone).toBe('America/New_York');
  expect(firstReadAge(data,now)).toEqual({level:0,since:'20:05'});
  const page=String(renderFirstPage({...data,changes:{...data.changes,rows:[{id:'zone',at:'2026-10-22T23:00:00Z',kind:'note',headline:'Synthetic change.'}]}},{now}));
  expect(page).toContain('<span class="first-date">19:00</span>');
});

test('renders a full composer day with no missing-value words and escapes text',()=>{
  const page=String(renderFirstPage(day()));
  expect(page).not.toMatch(/undefined|NaN|\[object Object\]|>null</);
  // Open questions live in Coplora: the page has no Waiting on you block, whatever the composer sends.
  expect(page).not.toContain('data-first-block="waiting"');
  expect(page).not.toContain('Waiting on you');
  // The standing view is the desk's now; the Book is only an archive.
  expect(page).toMatch(/Desk view (from |\()20 Oct/);
  expect(page).not.toMatch(/Book view|the Book's view/);
  expect(page).not.toContain('<script>');
  expect(page).toMatch(/Desk(&#0?39;|')s lean: buy/);
  expect(page).toMatch(/Market(&#0?39;|')s odds: 24% to reach \$85 \(\+0\.6% of portfolio\) · 18% to hit the sell line \$70 \(−0\.4%\)/);
});

test('a down card says the odds of falling to its target and rising to its exit; a card without a direction reads as up',()=>{
  const d=day(), up=d.orders[0]!.odds as any;
  const down={...up,direction:'down',target:70,exit:85,aboveTargetPct:undefined,belowExitPct:undefined,belowTargetPct:24,aboveExitPct:18};
  const page=String(renderFirstPage({...d,orders:[{...d.orders[0],odds:down}]}));
  expect(page).not.toMatch(/undefined|NaN|\[object Object\]|>null</);
  expect(page).toMatch(/Market(&#0?39;|')s odds: 24% to fall to \$70 \(\+0\.6% of portfolio\) · 18% to rise to the sell line \$85 \(−0\.4%\)/);
  // The bar runs from low prices to high, so a down card's target share comes first.
  expect(page).toContain('<i style="width:24%"></i><i style="width:58%"></i><i style="width:18%"></i>');
  const plain=String(renderFirstPage(d));
  expect(plain).toContain('<i style="width:18%"></i><i style="width:58%"></i><i style="width:24%"></i>');
});

test('an empty payload still renders every block with plain absence words',()=>{
  const page=String(renderFirstPage({at:'2026-10-22T14:05:00Z'}));
  expect(page).not.toMatch(/undefined|NaN|\[object Object\]/);
  for(const words of ['No orders today.','Account not read yet','Market prices not read yet.','Not checked yet'])expect(page).toContain(words);
  // Without a usable reading time the page cannot say how old its decisions are.
  expect(String(renderFirstPage({}))).toContain('Not refreshed: the last reading has no usable time');
});

test('fund tape rows never take a live level; markets take theirs under the real symbol',()=>{
  const page=String(renderFirstPage(day()));
  const row=(symbol:string)=>page.match(new RegExp(`<a class="first-row first-tape-row"[^>]*data-price-symbol="${symbol.replace('^','\\^')}"[\\s\\S]*?</a>`))?.[0]??'';
  expect(row('XLK')).toContain('data-price-kind="fund"');
  expect(row('XLK')).not.toContain('data-price-value');
  expect(row('XLK')).toContain('>via XLK<');
  expect(row('^NDX')).toContain('data-price-value');
  expect(row('^NDX')).toContain('data-price-futures="NQ=F"');
  expect(page).not.toContain('data-price-symbol="QQQ"');
  expect(row('BTC-USD')).toContain('data-price-value');
  expect(row('BTC-USD')).toContain('$104,380');
  // Fund proxies open their company sheet; real-only markets open their Yahoo quote in a new tab.
  expect(row('^NDX')).toContain('href="/co/QQQ"');
  expect(row('XLK')).toContain('href="/co/XLK"');
  expect(row('BTC-USD')).toContain('href="https://finance.yahoo.com/quote/BTC-USD/"');
  expect(row('BTC-USD')).toContain('target="_blank" rel="noopener noreferrer"');
  expect(row('^NDX')).not.toContain('target="_blank"');
});

test('a missing or implausible bitcoin price says unavailable with its time, never $0',()=>{
  const rule=(spot:unknown)=>({fitDateText:'Sun 18 Oct',freshness:fresh('2026-10-18'),lines:[{percentile:25,displayUSD:62000}],saleCashPctPortfolio:0,spot});
  for(const spot of [null,{priceUSD:37.35,againstText:'100.0% below the 25th line',freshness:fresh('2026-10-21')}]){
    const page=String(renderFirstPage({...day(),bitcoin:{...day().bitcoin,bandRule:rule(spot)}}));
    expect(page).toContain('Bitcoin price unavailable at 16:05.');
    expect(page).not.toContain('Bitcoin $0');
  }
  const priced=String(renderFirstPage({...day(),bitcoin:{...day().bitcoin,bandRule:rule({priceUSD:63054,againstText:'1.7% above the 25th line',freshness:fresh('2026-10-22T14:04:00Z','as of 16:04')})}}));
  expect(priced).toContain('Bitcoin $63,000 · 1.7% above the 25th line · as of 16:04');
});

test('the bitcoin block keeps its band lines, temperature and explanation in one fold the phone opens with More',()=>{
  const rule={fitDateText:'Sun 18 Oct',freshness:fresh('2026-10-18'),lines:[{percentile:25,displayUSD:62000},{percentile:75,displayUSD:140000}],saleCashPctPortfolio:0,
    spot:{priceUSD:63054,againstText:'1.7% above the 25th line',freshness:fresh('2026-10-22T14:04:00Z','as of 16:04')}};
  const page=String(renderFirstPage({...day(),bitcoin:{...day().bitcoin,bandRule:rule,reading:{asOf:'2026-10-22',freshness:fresh('2026-10-22'),temperature:{value:1.2,zone:'cool',note:'Synthetic'}}}}));
  const fold=page.slice(page.indexOf('<div class="first-more-body">'),page.indexOf('<label class="first-more"'));
  for(const words of ['Band lines 25th $62,000 · 75th $140,000','Bitcoin temperature','The score sets weekly buying']){expect(fold).toContain(words);expect(page.split(words)).toHaveLength(2);}
  // The spot against the lines stays outside the fold.
  expect(fold).not.toContain('Bitcoin $63,000');
  expect(page).toContain('<input type="checkbox" class="first-more-check" id="first-bitcoin-more" hidden>');
});

test('a change dated only by its day shows the day, never a made-up time',()=>{
  const rows=[{id:'b',at:'2026-10-22',kind:'book',reference:'book',headline:'The market updated.'},{id:'a',at:'2026-10-22T18:05:00Z',kind:'alarm',reference:'level-watch-state.json',headline:'Futures alarm.'}];
  const page=String(renderFirstPage({...day(),changes:{...day().changes,rows}}));
  expect(page).toContain('<span class="first-date">22 Oct</span><span class="first-change-text" title="The market updated.">');
  expect(page).toContain('<span class="first-date">20:05</span><span class="first-change-text" title="Futures alarm.">');
});

test('a note without a verdict carries a neutral tag; a Book plan change says so and opens the Book',()=>{
  const rows=[{id:'n',at:'2026-10-22T13:00:00Z',kind:'note',reference:'notes/r.md',headline:'Ficy Inc odds refreshed.'},
    {id:'p',at:'2026-10-22T13:05:00Z',kind:'plan',reference:'book',headline:'Plan step Buy the fund: now done.',verdict:'plan-changed'}];
  const page=String(renderFirstPage({...day(),changes:{...day().changes,rows}}));
  expect(page).toMatch(/Ficy Inc odds refreshed\.<\/span><span class="first-verdict kind">Note<\/span>/);
  expect(page).toContain('<a class="first-row first-change" href="/book" data-fit-row data-row-id="p">');
  expect(page.match(/Plan changed/g)).toHaveLength(1);
});

test('after the open a tape row on an earlier close names that day, a fund move says so, and the heading counts them',()=>{
  const rows=[{symbol:'QQQ',name:'Nasdaq 100',priceSymbol:'^NDX',unit:'points',level:29822,chg1d:-3.1,moveVia:'QQQ',moveAt:'2026-10-22T14:04:00Z',moveFreshness:fresh('2026-10-22T14:04:00Z'),closeDay:null,closes30:closes(30,500),freshness:old('2026-10-21','from 21 Oct')},
    {symbol:'^VIX',name:'VIX',priceSymbol:'^VIX',unit:'vix',level:16.68,chg1d:2.4,moveVia:null,closeDay:'2026-10-21',closes30:closes(30,16),freshness:old('2026-10-21','from 21 Oct')}];
  const page=String(renderFirstPage({...day(),tape:{freshness:fresh('2026-10-21'),todayAt:'2026-10-22T14:04:00Z',rows}}));
  expect(page).toContain('as of 16:04 · 1 on the 21 Oct close');
  expect(page).toMatch(/title="No price today; close 21 Oct, \+2\.4% that day">21 Oct</);
  expect(page).toMatch(/title="Today's move of the QQQ fund at 16:04">−3\.1%</);
  expect((page.match(/data-price-keep-move/g)??[]).length).toBe(2);
});

test('a bought order on an old account reading shows its words, never the Bought chip',()=>{
  const orders=(page:string)=>page.slice(page.indexOf('data-first-block="orders"'),page.indexOf('data-first-block="changes"'));
  expect(orders(String(renderFirstPage(day())))).toContain('first-status bought');
  const stale=orders(String(renderFirstPage(day({stale:true}))));
  expect(stale).not.toContain('first-status bought');
  expect(stale).toContain('Not checked since 22 Oct · broker not connected');
});

test('a failed read shows one quiet line in the block it affects',()=>{
  const page=String(renderFirstPage({...day(),errors:['Standing plans setup: standing-plans.json could not be read or is malformed. No private values are shown.','plan: Missing YAML front matter.','plan: Invalid chapter metadata.','Market unavailable.']}));
  const block=(key:string)=>page.slice(page.indexOf(`data-first-block="${key}"`),page.indexOf('</section>',page.indexOf(`data-first-block="${key}"`)));
  expect(block('bitcoin')).toMatch(/Couldn(&#0?39;|')t read the bitcoin plan: its setup file could not be read\./);
  expect(block('orders').match(/first-problem/g)?.length).toBe(1);
  expect(block('orders')).toMatch(/the Book(&#0?39;|')s plan: its chapter header is missing or incomplete/);
  expect(block('tape')).toContain('Couldn');
  expect(block('tape')).not.toContain('first-problem first-warn');
  expect(page).not.toContain('standing-plans.json');
});

test('disagreements mark their own rows by rowId',()=>{
  const page=String(renderFirstPage(day()));
  const order=page.slice(page.indexOf('data-row-id="order:ficx"'),page.indexOf('data-row-id="order:ficy"'));
  expect(order).toContain('first-issue');
  expect(page).not.toContain('Disagrees with your agreements');
  expect(page.slice(page.indexOf('data-row-id="order:ficy"'),page.indexOf('data-first-block="changes"'))).not.toContain('first-issue');
  expect(page.slice(page.indexOf('data-row-id="line:FICZ"'))).toContain('Line differs from the Book');
});

test('every block heading carries its age',()=>{
  const page=String(renderFirstPage(day()));
  for(const words of ['account as of 16:02','purchases as of 2026-10-22','prices as of 2026-10-22T14:04:00Z','calendar checked 20 Oct','through 21 Oct','Close 21 Oct'])expect(page).toContain(words);
});

test('the return heading dates the newest numeric column, with the statement as fallback',()=>{
 const d=day();
 for(const [portfolioPct,benchmarkPct,expected] of [[0,.3,'22 Oct'],[.4,null,'22 Oct'],[null,0,'22 Oct'],[null,null,'21 Oct']] as const) {
  const returns={...d.returns,windows:[{...d.returns.windows[0],sessionDate:'2026-10-22',portfolioPct,benchmarkPct}]};
  const html=block(String(renderFirstPage({...d,returns})),'returns');
  expect(html).toContain(`through ${expected}`);
  expect(html).toContain('Today 22 Oct');
 }
 // A number without a known session day cannot date the header.
 expect(block(String(renderFirstPage(d)),'returns')).toContain('through 21 Oct');
});

const block=(page:string,key:string)=>{const at=page.indexOf(`data-first-block="${key}"`);return at<0?'':page.slice(at,page.indexOf('</section>',at));};
const minutes=(at:string,n:number)=>Date.parse(at)+n*60_000;

test('an open page ages its last successful read through failed reads, past 10 and 30 minutes and across midnight',()=>{
  const d=day(),at=d.at;
  // Failed, unavailable, errored and undated reads all keep the last reading.
  const kept=[null,{data:{unavailable:true}},{data:{error:'read failed'}},{data:{...d,at:'not a time'}}].reduce((data,body)=>acceptFirstRead(data,body),d);
  expect(kept).toBe(d);
  const fresh=String(renderFirstPage(kept,{now:minutes(at,3)}));
  expect(block(fresh,'orders')).toContain('first-status bought');
  expect(block(fresh,'lines')).toContain('>Armed<');
  expect(firstReadAge(kept,minutes(at,11)).level).toBe(1);
  const unchecked=String(renderFirstPage(kept,{now:minutes(at,11)}));
  expect(block(unchecked,'orders')).not.toContain('first-status bought');
  expect(block(unchecked,'orders').match(/Not checked · 16:05/g)?.length).toBe(2);
  expect(block(unchecked,'orders')).not.toContain('Waits: results');
  expect(block(unchecked,'lines')).toContain('not checked since 16:05');
  expect(block(unchecked,'lines')).not.toContain('>Armed<');
  expect(unchecked).toContain('Not checked since 16:05</span>');
  expect(unchecked).not.toContain('Disagrees with your agreements');
  const unread=String(renderFirstPage(kept,{now:minutes(at,31)}));
  expect(unread).toContain('Not refreshed since 16:05');
  for(const key of ['waiting','orders','changes','bitcoin','cash','lines','calendar'])expect(unread).not.toContain(`data-first-block="${key}"`);
  for(const key of ['holdings','returns','breadth','tape'])expect(unread).toContain(`data-first-block="${key}"`);
  // 23:55 to 00:05 Berlin is only ten minutes, but the day has changed: Today is withdrawn and
  // ages written as a bare time get their date.
  const late={...d,at:'2026-10-22T21:55:00Z'},midnight=String(renderFirstPage(late,{now:Date.parse('2026-10-22T22:05:00Z')}));
  expect(midnight).toContain('Not refreshed since 22 Oct 23:55');
  expect(midnight).not.toContain('data-first-block="orders"');
  expect(midnight).toContain('Account: live IBKR 22 Oct 16:02');
  // The next successful read brings Today back.
  const next=acceptFirstRead(late,{data:{...d,at:'2026-10-22T22:06:00Z'}});
  expect(next.at).toBe('2026-10-22T22:06:00Z');
  expect(String(renderFirstPage(next,{now:Date.parse('2026-10-22T22:06:30Z')}))).toContain('data-first-block="orders"');
});

// Staggered fixture timestamps make each item lapse at its own deadline,
// before the page-level step at ten minutes.
function nearDeadlines() {
  const d:any=day(),todo={...d.orders[0],id:'fict01',rowId:'order:fict01',symbol:'FICT01',name:'Fict One',status:status('to-do','To do'),statusText:'To do',stateUntil:'2026-10-22T14:12:00Z',
    odds:{...d.orders[0].odds,freshness:fresh('2026-10-22T13:40:00Z',undefined,'2026-10-22T14:11:00Z')}};
  const waits={...d.orders[1],stateUntil:'2026-10-22T14:08:00Z'};
  return {...d,
    agreement:{checkedAt:'2026-10-22T13:36:00Z',result:'passed',disagreements:[],freshness:fresh('2026-10-22T13:36:00Z','as of 15:36','2026-10-22T14:06:00Z'),text:'Checked against your agreements and account at 15:36'},
    waiting:[{...d.waiting[0],stateUntil:'2026-10-22T14:07:00Z'}],orders:[todo,waits],
    // The watch's own status reading ends Armed at 14:07:30, before the price's 14:09.
    lines:[{...d.lines[0],stateUntil:'2026-10-22T14:07:30Z'}],
    calendar:{...d.calendar,rows:[{rowId:'cal:cpi',date:'2026-10-22',at:'2026-10-22T14:06:00Z',title:'Consumer sentiment',kind:'macro'},...d.calendar.rows]},
    returns:{...d.returns,windows:[{...d.returns.windows[0],freshness:fresh('2026-10-22T14:00:00Z','as of 16:00','2026-10-22T14:10:00Z')}]},
    breadth:{...d.breadth,freshness:fresh('2026-10-21','as of 21 Oct','2026-10-22T14:10:00Z')},
  };
}
test('a retained read lapses each piece of evidence at its own deadline, before the 10-minute step',()=>{
  const d=nearDeadlines(),at=(t:string)=>String(renderFirstPage(d,{now:Date.parse(`2026-10-22T${t}Z`)}));
  const first=at('14:05:30');
  expect(block(first,'orders')).toContain('first-status to-do');
  expect(block(first,'orders')).toContain('Waits: results');
  expect(block(first,'lines')).toContain('>Armed<');
  expect(first).toContain('Checked against your agreements and account at 15:36');
  expect(block(first,'calendar')).toContain('Consumer sentiment');
  expect(first).not.toContain('data-ask-answer="Keep"');
  // 14:06: the check's 30 minutes are up and the event has started.
  const six=at('14:06:00');
  expect(six).not.toContain('Checked against your agreements and account');
  expect(six).toContain('Not checked since 15:36');
  expect(block(six,'calendar')).not.toContain('Consumer sentiment');
  expect(block(six,'calendar')).toContain('Ficx Corp results');
  // 14:07 the question's deadline, 14:07:30 the line's watch status, 14:08 the waiting order's, 14:09
  // the line price's 5 minutes.
  expect(block(at('14:07:00'),'waiting')).not.toContain('data-ask-answer');
  expect(block(at('14:07:29'),'lines')).toContain('>Armed<');
  expect(block(at('14:07:30'),'lines')).not.toContain('>Armed<');
  expect(block(at('14:08:00'),'orders')).not.toContain('Waits: results');
  const nine=at('14:09:00');
  expect(block(nine,'lines')).not.toContain('>Armed<');
  expect(block(nine,'lines')).toContain('prices from 2026-10-22T14:04:00Z');
  // 14:10 the Today return and breadth turn old in Glance.
  const ten=at('14:10:00');
  expect(block(ten,'returns')).toContain('first-return-label first-warn');
  expect(block(ten,'breadth')).toContain('first-age first-warn');
  expect(block(first,'returns')).not.toContain('first-old');
  expect(block(ten,'returns')).toMatch(/first-return-you up first-old/);
  expect(block(first,'breadth')).not.toContain('first-old');
  expect(block(first,'tape')).not.toContain('first-price-old');
  expect(block(ten,'breadth')).toMatch(/<strong class="num first-old">31%/);
  // 14:11 the odds' own deadline: their numbers and bar give way to the composer's words for old odds.
  expect(block(at('14:10:59'),'orders')).toContain('24% to reach $85');
  const odds=block(at('14:11:00'),'orders');
  expect(odds).toContain('Odds from 22 Oct are out of date; ask for fresh odds');
  expect(odds).not.toContain('24% to reach');
  expect(odds).not.toContain('first-odds-bar');
  // 14:12 the account's 10 minutes: To do is no longer known, and Glance's account turns old.
  const twelve=at('14:12:00');
  expect(block(twelve,'orders')).not.toContain('first-status to-do');
  expect(block(twelve,'orders')).toContain('Not checked · 16:02');
  expect(block(twelve,'orders')).toContain('account from 16:02');
  expect(twelve).toMatch(/<span class="first-warn" title="2026-10-22T14:02:00Z">Account: live IBKR 16:02<\/span>/);
  expect(firstReadAge(d,Date.parse('2026-10-22T14:14:00Z')).level).toBe(0);
  // Settled rows leave at their own removal time.
  const settled={...d,orders:[{...d.orders[0],status:status('expired','Expired'),statusText:'Expired',stateUntil:'2026-10-22T14:07:00Z'}],
    waiting:[{...d.waiting[0],status:{state:'expired',visible:true,text:'Expired'},statusText:'Expired',canAnswer:false,stateUntil:'2026-10-22T14:07:00Z'}]};
  expect(block(String(renderFirstPage(settled,{now:Date.parse('2026-10-22T14:06:59Z')})),'orders')).toContain('data-row-id="order:fict01"');
  const removed=String(renderFirstPage(settled,{now:Date.parse('2026-10-22T14:07:00Z')}));
  expect(block(removed,'orders')).not.toContain('data-row-id="order:fict01"');
  expect(removed).not.toContain('data-row-id="open:q1"');
  // Past all item deadlines, nothing certified is left.
  const late=at('14:14:00');
  for(const gone of ['first-status to-do','>Armed<','Checked against your agreements and account','Consumer sentiment','data-ask-answer'])expect(late).not.toContain(gone);
});

// A browser-free mount: the root keeps the markup as text and answers only for the page and the
// given price rows; layout never runs (no animation frames). Globals are restored afterwards, once the
// charts module the mount loads in the background has settled.
async function mounted(run:(env:{root:any,listeners:Map<string,()=>void>,reads:()=>number})=>Promise<void>|void,rows:any[]=[]) {
  const page={style:{setProperty(){},removeProperty(){}},getBoundingClientRect:()=>({top:0})};
  const root:any={html:'',set innerHTML(v:string){this.html=v;},get innerHTML(){return this.html;},
    querySelector:(s:string)=>s==='[data-first-page]'&&root.html?page:null,
    querySelectorAll:(s:string)=>s==='[data-price-symbol]'?rows:rows.filter(r=>s===`[data-price-symbol="${r.dataset.priceSymbol}"]`),
    contains:()=>false,addEventListener(){},removeEventListener(){}};
  const listeners=new Map<string,()=>void>();
  let reads=0;
  const globals:any={document:{hidden:false,activeElement:null,querySelector:()=>null,addEventListener:(k:string,f:()=>void)=>listeners.set(k,f),removeEventListener(){}},
    matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),ResizeObserver:class {observe(){}disconnect(){}},
    requestAnimationFrame:()=>1,cancelAnimationFrame(){},CSS:{escape:(s:string)=>s},
    fetch:async()=>{reads++;throw new Error('desk unreachable');},window:{addEventListener(){},removeEventListener(){}}};
  const saved=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  try {
    for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
    await run({root,listeners,reads:()=>reads});
    // @ts-expect-error No-build browser module. A load that failed elsewhere is not this test's concern.
    await import('../web/js/first-charts.js').catch(()=>{});
  } finally {
    setSystemTime();
    for(const [key,descriptor] of saved)descriptor?Object.defineProperty(globalThis,key,descriptor):delete (globalThis as any)[key];
  }
}

test('the mounted page lapses a retained read through failed reads, even on a clock running behind',async()=>{
  await mounted(async({root,listeners,reads})=>{
    // This machine's clock is 3 minutes behind the desk: the 14:05 reading arrives at 14:02 local.
    setSystemTime(new Date('2026-10-22T14:02:00Z'));
    const mount=mountFirstPage(root,nearDeadlines(),{refreshUrl:'/api/first',refreshMs:3_600_000});
    try {
      expect(root.html).toContain('first-status to-do');
      expect(root.html).toContain('Checked against your agreements and account at 15:36');
      expect(root.html).toContain('Consumer sentiment');
      // 1 minute later on this machine is 14:06 at the desk: the check and the event lapse on a failed read.
      setSystemTime(new Date('2026-10-22T14:03:00Z'));
      listeners.get('visibilitychange')!();
      await new Promise(r=>setTimeout(r,0));
      expect(reads()).toBe(1);
      expect(root.html).toContain('Not checked since 15:36');
      expect(root.html).not.toContain('Consumer sentiment');
      expect(root.html).toContain('>Armed<');
      // 14:09 at the desk: Armed goes, without any read.
      setSystemTime(new Date('2026-10-22T14:06:00Z'));mount.tick();
      expect(root.html).not.toContain('>Armed<');
      expect(root.html).toContain('first-status to-do');
      // 14:12: To do goes; still before the page's own 10-minute step.
      setSystemTime(new Date('2026-10-22T14:09:00Z'));mount.tick();
      expect(root.html).not.toContain('first-status to-do');
      expect(root.html).toContain('Not checked · 16:02');
      expect(root.html).not.toContain('Not refreshed');
      // 14:36: the page's 30-minute step withdraws Today.
      setSystemTime(new Date('2026-10-22T14:33:00Z'));mount.tick();
      expect(root.html).toContain('Not refreshed since 16:05');
    } finally { mount.dispose(); }
  });
});

test('a current live quote lifts a saved tape level and move out of their old dimming, and an old one dims them again',async()=>{
  const cell=(old:boolean)=>({textContent:'',title:'',classList:{values:new Set<string>(old?['first-price-old']:[]),toggle(key:string,on:boolean){if(on)this.values.add(key);else this.values.delete(key);}},querySelectorAll:()=>[]});
  const level=cell(true),change=cell(true);
  const row={dataset:{priceSymbol:'^NDX',priceKind:'real',priceUnit:'points',priceCloseDate:'2026-10-21'},querySelectorAll:(s:string)=>s==='[data-price-value]'?[level]:s==='[data-price-change]'?[change]:[]};
  await mounted(async({root})=>{
    const at='2026-10-22T14:05:00Z';
    setSystemTime(new Date(at));
    const mount=mountFirstPage(root,{...nearDeadlines(),at,clock:marketClock(at)},{refreshUrl:null});
    try {
      const quote={symbol:'^NDX',currency:'USD',price:24100,changePct:.4,at,label:'Delayed',source:'Yahoo',quoteDay:'2026-10-22'};
      mount.applyPrices([quote],marketClock(at));
      expect(level.classList.values.has('first-price-old')).toBe(false);
      expect(change.classList.values.has('first-price-old')).toBe(false);
      // Past the delayed quote's 30 minutes the live values dim again.
      setSystemTime(new Date(Date.parse(at)+30*60_000+1));
      mount.applyPrices([quote],marketClock(at));
      expect(level.classList.values.has('first-price-old')).toBe(true);
      expect(change.classList.values.has('first-price-old')).toBe(true);
    } finally { mount.dispose(); }
  },[row]);
});

// The data builder's composer inputs (test/first-page-expiry.test.ts): one limit order good for 22 Oct.
function composerInputs(asOf:string):FirstPageInputs {
  const idea={id:'synthetic-order',createdAt:'2026-10-22T14:00:00Z',source:'interactive',symbol:'SYN',action:'buy',direction:'long',horizonDays:20,thesis:'Synthetic',orderIntent:{kind:'limit',side:'buy',price:100,currency:'USD',unit:'share',quantity:1,state:'open',validUntil:'2026-10-22'}};
  return {book:null,chapters:[],plan:[],open:[],labels:[],levels:[],switches:[],ideas:[idea],openIdeas:{ideas:[{id:idea.id,decision:idea}]},cards:{cards:[],warnings:[]},
    account:{asOf,source:'ibkr_last_live',baseCurrency:'EUR',cashPct:100,investedPct:0,holdings:[],fillsToday:[]},accountSnapshot:null,standingPlans:[],scoreHistory:{},changes:{rows:[],warnings:[]},calendar:[],calendarEvidence:{checkedAt:'2026-10-22',through:'2026-12-31'},performance:null,market:null,prices:[],histories:{},names:{},ask:{available:true,turns:[]},observations:{observations:{},warnings:[]},levelState:null,levelStatus:null,priceWatch:{plans:[]},alarmDelivery:null,check:null,refresh:null,errors:[]} as unknown as FirstPageInputs;
}
test('cancelled families disappear from the plan and the next action',()=>{
  const inputs=composerInputs('2026-10-22T16:09:00Z'), root=inputs.ideas[0]!;
  const amendment={...root,id:'synthetic-amendment',amends:root.id,createdAt:'2026-10-22T14:30:00Z'};
  const cancelled={...amendment,id:'synthetic-cancel',amends:amendment.id,action:'cancel',createdAt:'2026-10-22T15:00:00Z'};
  inputs.ideas.push(amendment,cancelled);
  inputs.openIdeas.ideas=[];
  inputs.plan=[
    {id:'completed',title:'Completed example',date:'2026-10-21',condition:'Done',state:'done',ideaId:root.id},
    {id:'cancelled-root',title:'Cancelled root',date:'2026-10-23',condition:'When ready',state:'next',ideaId:root.id},
    {id:'cancelled-amendment',title:'Cancelled amendment',date:'2026-10-24',condition:'When ready',state:'waiting',ideaId:amendment.id},
    {id:'independent',title:'Independent example',date:'2026-10-25',condition:'When ready',state:'next'},
  ];
  const page=composeFirstPage(inputs,'2026-10-22T16:10:00Z');
  expect(page.planSteps.map(p=>p.id)).toEqual(['completed','independent']);
  expect(page.ordersNext).toContain('Independent example');
  expect(composeFirstPage(inputs,'2026-10-22T14:45:00Z').ordersNext).toContain('Cancelled root');
});
test('composed expired and skipped orders keep their own words past the account deadline',()=>{
  const skipped=composerInputs('2026-10-22T16:09:00Z');
  (skipped as any).cards.cards=[{status:'computed',symbol:'SYN',timestamp:'2026-10-22T14:30:00Z',inputs:{position:{kind:'shares',quantity:1}},ownerChoice:{choice:'skipped',choiceAt:'2026-10-22T15:00:00Z'}}];
  for(const [inputs,date,state] of [[composerInputs('2026-10-23T16:09:00Z'),'2026-10-23','expired'],[skipped,'2026-10-22','skipped']] as const){
    const page=composeFirstPage(inputs,`${date}T16:10:00Z`) as any;
    expect(page.account.freshness.freshUntil).toBe(`${date}T16:19:00.000Z`);
    expect(page.orders[0].status.state).toBe(state);
    // 16:20: the account has lapsed, ten minutes after the read; the settled order keeps its words.
    const later=block(String(renderFirstPage(page,{now:Date.parse(`${date}T16:20:00Z`)})),'orders');
    expect(later).toContain('data-row-id="order:synthetic-order"');
    expect(later).toContain(`>${page.orders[0].statusText}<`);
    expect(later).not.toContain('Not checked');
  }
});

test('a reading stamped in the future or without a time cannot certify anything',()=>{
  const d=nearDeadlines();
  const future=String(renderFirstPage({...d,at:'2026-10-22T14:20:00Z'},{now:Date.parse('2026-10-22T14:05:00Z')}));
  expect(future).toContain('Not refreshed: the last reading has no usable time');
  expect(future).not.toContain('data-first-block="orders"');
  expect(firstReadAge({...d,at:'2026-10-22T14:05:04Z'},Date.parse('2026-10-22T14:05:00Z')).level).toBe(0);
  for(const at of ['not a time',undefined])expect(String(renderFirstPage({...d,at},{now:Date.parse('2026-10-22T14:05:00Z')}))).toContain('Not refreshed: the last reading has no usable time');
});

test('the tape column follows the session clock across the 27 Oct open, in the clock-change gap',()=>{
  // Europe is on winter time from 25 Oct, New York not until 1 Nov: the open is 13:30 UTC, 14:30 in Berlin.
  const header=(page:string)=>page.match(/data-price-session-header>([^<]*)</)?.[1];
  const before={...day(),at:'2026-10-27T13:20:00Z',date:'2026-10-27',clock:marketClock('2026-10-27T13:20:00Z')};
  expect(before.clock.sessionOpen).toBe('2026-10-27T13:30:00.000Z');
  expect(header(String(renderFirstPage(before,{now:Date.parse('2026-10-27T13:29:00Z')})))).toBe('Since close');
  // The open tab crosses the open with failed reads: the old reading's clock still turns at 13:30.
  expect(acceptFirstRead(before,null)).toBe(before);
  expect(header(String(renderFirstPage(before,{now:Date.parse('2026-10-27T13:31:00Z')})))).toBe('Today');
  // A successful read after the open brings the new clock; the page shows the regular session.
  const after=acceptFirstRead(before,{data:{...before,at:'2026-10-27T13:31:00Z',clock:marketClock('2026-10-27T13:31:00Z')}});
  expect(after.clock.at).toBe('2026-10-27T13:31:00Z');
  expect(header(String(renderFirstPage(after,{now:Date.parse('2026-10-27T13:32:00Z')})))).toBe('Today');
});

test('giants, Today and deadlines from the real composer: closes, weights, section age, dated old closes, Today reason, a lapsing account',async()=>{
  const home=mkdtempSync(join(tmpdir(),'first-page-view-'));
  try{
    const child=Bun.spawn([process.execPath,'test/fixtures/first-page-view-probe.ts',join(home,'data')],{cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:home},stdout:'pipe',stderr:'pipe'});
    const [code,out,error]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    expect(error).toBe('');expect(code).toBe(0);
    const {giants,html,laterHtml,today,near}=JSON.parse(out);
    expect(giants.length).toBeGreaterThan(0);
    const giantsBlock=block(html,'giants'),row=(page:string,symbol:string)=>block(page,'giants').match(new RegExp(`<a class="first-row first-giant"[^>]*data-price-symbol="${symbol}"[\\s\\S]*?</a>`))?.[0]??'';
    // Market's own field names reach the page: the saved close, the 200-day gap and the volume ratio.
    const apple=giants.find((g:{symbol:string})=>g.symbol==='AAPL');
    expect(row(html,'AAPL')).toContain(`data-price-value>${apple.close.toFixed(2)}<`);
    expect(row(html,'AAPL')).toContain('against the 200-day average');
    expect(row(html,'AAPL')).toContain('× usual');
    expect(row(html,'AAPL')).toContain('not held');
    expect(row(html,'NVDA')).toContain('your weight 4.5%');
    expect(row(html,'NVDA')).toContain('>4.5%<');
    expect(giantsBlock).toContain('close as of 21 Oct');
    expect(giantsBlock).not.toMatch(/undefined|NaN/);
    // Ten days later every close is old: the section warns and each row shows its close's date.
    expect(block(laterHtml,'giants')).toContain('first-age first-warn');
    expect(row(laterHtml,'AAPL')).toContain('data-price-change>21 Oct<');
    expect(row(laterHtml,'AAPL')).toContain('class="num first-price-old" data-price-value');
    // Every saved tape level and move is old by then (the demo's saved quotes already are at the read,
    // by the price rule), and the breadth figure dims.
    expect(block(laterHtml,'tape')).toMatch(/first-tape-level num first-price-old" data-price-value/);
    expect(block(laterHtml,'tape')).toMatch(/first-tape-change num [a-z-]* ?first-price-old" data-price-change/);
    expect(block(laterHtml,'breadth')).toContain('first-old');
    // Today's numbers are missing in the demo (no euro rate read today): the reason shows, with Today's own date.
    expect(today.portfolioPct).toBeNull();
    expect(block(html,'returns')).toContain(`first-return-reason" title="${today.reason.replace(/'/g,'&#39;')}"`);
    expect(block(html,'returns')).toContain('>Today 22 Oct<');
    // An account read 9 minutes before the page, in the US session: the composer's own deadlines end
    // its 10 minutes 1 minute after the read, and the open page stops calling the order To do then.
    expect(near.account.freshUntil).toBe('2026-10-22T17:01:00.000Z');
    expect(near.orders.some((o:{state:string,stateUntil:string})=>o.state==='to-do'&&o.stateUntil==='2026-10-22T17:01:00.000Z')).toBe(true);
    expect(block(near.atRead,'orders')).toContain('first-status to-do');
    expect(block(near.twoLater,'orders')).not.toContain('first-status to-do');
    expect(block(near.twoLater,'orders')).toContain('Not checked · 18:51');
    expect(near.twoLater).toContain('<span class="first-warn" title="2026-10-22T16:51:00.000Z">Account: saved IBKR from 22 Oct 18:51</span>');
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('on desktop the short Today lists fill their column; the phone keeps their caps',()=>{
  const page=String(renderFirstPage(day()));
  for(const key of ['changes','lines','calendar'])expect(page).toMatch(new RegExp(`data-first-fit="${key}"[^>]*data-fit-fill`));
  for(const key of ['orders','holdings','tape'])expect(page).not.toMatch(new RegExp(`data-first-fit="${key}"[^>]*data-fit-fill`));
});

test('the recording view names order weights, never counts, and masks euro amounts and share counts',async()=>{
  // @ts-expect-error No-build browser formats.
  const {maskAmounts,recordingView}=await import('../web/js/util.js');
  const d=day();d.orders=d.orders.map((o:any)=>({...o,sizePct:2}));
  const page=String(renderFirstPage(d,{recording:true}));
  expect(page).toMatch(/Buy 2(\.0)?% of your portfolio in Ficx Corp/);
  expect(page).not.toContain('Buy 40 Ficx Corp');
  expect(maskAmounts('Value €123,456 · +€1,468 on 26 Oct · EUR 5,000 · 4 200 € · about 18 shares · 2 contracts')).toBe('Value €••• · +€••• on 26 Oct · €••• · €••• · about •• shares · •• contracts');
  expect(maskAmounts('limit $75 · 2.3% of your portfolio · insiders bought shares')).toBe('limit $75 · 2.3% of your portfolio · insiders bought shares');
  expect(recordingView('a=1; oml-view=recording')).toBe(true);
  expect(recordingView('oml-view=')).toBe(false);
});
