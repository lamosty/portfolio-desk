import {expect,test,setSystemTime} from 'bun:test';
import {breadthReadings} from '../src/calc/breadth';
import {themeRanks} from '../src/calc/themes';
import {refiningMargin} from '../src/data/fred';
import {continuousHours,publicPrice,SharedPrices} from '../src/web/prices';
import {config} from '../src/config';
import {withLivePrices} from '../src/data/access';
import {withPoliteHttp} from '../src/data/polite-http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TAPE_ROWS,formatLevel,bigMoveMultiple} from '../web/js/market-tape.js';
const previousWindow=globalThis.window;
// @ts-expect-error Minimal no-build chart module host.
globalThis.window={addEventListener(){}};
// @ts-expect-error No-build browser renderer.
const {tapeGroups,themesTable}=await import('../web/js/market-tables.js');
globalThis.window=previousWindow;
// @ts-expect-error No-build browser updater.
import {applyPrices} from '../web/js/site-prices.js';
import {leadershipRatios,tapeSession} from '../web/js/market-tape.js';
const dates=Array.from({length:280},(_,i)=>new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10));
const rising=dates.map((date,i)=>({date,close:100+i})),falling=dates.map((date,i)=>({date,close:500-i}));
test('tape identifies real levels, starts currencies with EUR/USD, and never renders fund prices as levels',()=>{
 expect(TAPE_ROWS.find(r=>r.realSymbol==='HG=F')?.unit).toBe('usd');
 for(const r of TAPE_ROWS.filter(r=>r.kind==='fund'))expect(formatLevel(99,r)).toBe('fund');
 const rendered=String(tapeGroups('cross',{rows:[{symbol:'HYG',close:98765,asOf:'2026-10-21'}]},null,{state:'US open'}));
 expect(rendered).not.toContain('98765');expect(rendered).not.toContain('data-price-label');
 expect(rendered.indexOf('Euro in dollars')).toBeLessThan(rendered.indexOf('Dollar in yen'));
 expect(rendered).toContain('https://finance.yahoo.com/quote/BZ%3DF/');expect(rendered).toContain('target="_blank" rel="noopener noreferrer"');expect(rendered).toContain('href="/co/USO"');
 expect(rendered).toContain('data-price-symbol="CL=F"');expect(rendered).toContain('data-price-symbol="^VIX"');
});
test('big move is strictly over 2.5 times median absolute returns, with no mark for thin history',()=>{
 const closes=Array.from({length:30},(_,i)=>100*1.01**i);
 expect(bigMoveMultiple(2.51,closes)).toBeCloseTo(2.51);expect(bigMoveMultiple(2.49,closes)).toBeNull();expect(bigMoveMultiple(5,[100,101])).toBeNull();expect(bigMoveMultiple(5,closes.slice(1))).toBeNull();
});
test('weekly breadth uses paired stocks and refuses gaps rather than bridging them',()=>{
 const result=breadthReadings(['UP','DOWN'],new Map([['UP',rising],['DOWN',falling]]),dates);
 expect(result.readings.pctUpLastSession!.value).toBe(50);expect(result.readings.pctAbove200d!.value).toBe(50);
 expect(result.readings.pctAbove200d!.change1w).toBe(0);expect(result.readings.newHighs252d!.value).toBe(1);
 expect(result.readings.medianRsi14!.value).toBe(50);expect(result.readings.medianVolatility20d!.value).toBeGreaterThan(0);
 const gapped=rising.filter((_,i)=>i!==270),missing=breadthReadings(['UP'],new Map([['UP',gapped]]),dates);
 expect(missing.readings.pctAbove200d!.value).toBeNull();expect(missing.readings.medianVolatility20d!.value).toBeNull();
});
test('theme ranks measure raw returns using current members; trails exist only on full request',()=>{
 const themes=[{theme:'Up',constituents:['UP']},{theme:'Down',constituents:['DOWN']}],hist=new Map([['UP',rising],['DOWN',falling]]);
 const compact=themeRanks(themes,hist,dates);expect(compact.get('Up')?.rank).toBe(1);expect(compact.get('Down')?.rank).toBe(2);expect(compact.get('Up')?.rankChange1w).toBe(0);expect(compact.get('Up')).not.toHaveProperty('rankTrail');
 const full=themeRanks(themes,hist,dates,true);expect(full.get('Up')?.rankTrail).toHaveLength(20);expect(full.get('Up')?.rankTrail?.at(-1)?.date).toBe(dates.at(-1)!);
 const table=String(themesTable([{theme:'One',rank:1,rankChange1w:2,median20d:2,median60d:4,pctAbove200d:80}],{full:true}));expect(table).toContain('60 days');expect(table).toContain('&gt; 200d');expect(table).toContain('▲2');
});
test('refining margin uses exact common dates and gallon conversion',()=>{
 const obs=(xs:[string,number][])=>xs.map(([date,value])=>({date,value}));
 const r=refiningMargin(obs([['2026-10-12',60],['2026-10-19',70],['2026-10-20',200]]),obs([['2026-10-12',2],['2026-10-19',3]]),obs([['2026-10-12',2],['2026-10-19',4],['2026-10-21',9]]));
 expect(r.date).toBe('2026-10-19');expect(r.value).toBe(70);expect(r.chg1w).toBe(46);expect(refiningMargin([],[],[]).missing).toBe(true);
});
test('leadership uses relative compounded returns and exact dates, never subtracts percentage moves',()=>{
 const rows=[{symbol:'RSP',asOf:'2026-10-21',chg5d:10,chg20d:20,closes30:[{date:'2026-10-21',close:110}]},{symbol:'SPY',asOf:'2026-10-21',chg5d:5,chg20d:10,closes30:[{date:'2026-10-21',close:100}]}];
 const r=leadershipRatios(rows)[0]!;expect(r.chg5d).toBeCloseTo((1.1/1.05-1)*100);expect(r.closes30[0]!.close).toBe(1.1);
 rows[1]!.asOf='2026-10-20';expect(leadershipRatios(rows)[0]!.chg5d).toBeNull();
});
test('continuous polling respects New York Sunday reopening and Friday close across DST',()=>{
 expect(continuousHours('2026-10-25T21:59:00Z')).toBe(false);expect(continuousHours('2026-10-25T22:00:00Z')).toBe(true);
 expect(continuousHours('2026-11-01T22:59:00Z')).toBe(false);expect(continuousHours('2026-11-01T23:00:00Z')).toBe(true);
 expect(continuousHours('2026-10-23T21:00:00Z')).toBe(false);
 expect(tapeSession({state:'US open',phase:'regular',sessionOpen:'2026-10-28T13:30:00Z',sessionClose:'2026-10-28T20:00:00Z'},new Date('2026-10-28T14:00:00Z')).header).toBe('Today');
 expect(tapeSession({state:'US closed',phase:'premarket',sessionOpen:'2026-10-22T13:30:00Z',sessionClose:'2026-10-22T20:00:00Z'},new Date('2026-10-22T05:40:00Z')).overnight).toBe(true);
});
test('Yahoo quotes retain settlement on the original scale and reject the wrong currency',async()=>{
 const cfg=config(),sources=cfg.ownTermsSources;cfg.ownTermsSources=['yahoo'];
 const old=globalThis.fetch;globalThis.fetch=(async()=>Response.json({chart:{result:[{meta:{symbol:'CL=F',currency:'USD',regularMarketPrice:99.87,regularMarketTime:1792656299,chartPreviousClose:97.15}}]}})) as unknown as typeof fetch;
 // A private pacing folder: the installed user's Yahoo gate, shared with the level watcher, stays untouched.
 let clock=Date.now();const stateDir=mkdtempSync(join(tmpdir(),'market-density-')),isolated=<T,>(work:()=>T)=>withPoliteHttp({stateDir,now:()=>clock,sleep:async(ms:number)=>{clock+=ms;}},work);
 try{const q=await isolated(()=>withLivePrices(()=>publicPrice({symbol:'CL=F',currency:'USD'},new AbortController().signal)));expect(q?.previousClose).toBe(97.15);expect(q?.changePct).toBeCloseTo((99.87/97.15-1)*100);expect(await isolated(()=>withLivePrices(()=>publicPrice({symbol:'CL=F',currency:'EUR'},new AbortController().signal)))).toBeUndefined();}finally{cfg.ownTermsSources=sources;globalThis.fetch=old;rmSync(stateDir,{recursive:true,force:true});}
});

test('reading the shared price observations never starts a poll and returns isolated records',()=>{
 let polls=0;const saved=[{symbol:'SPY',price:100,currency:'USD',at:'2026-10-21T20:00:00Z',source:'IBKR',label:'Live' as const}];
 const loop=new SharedPrices(async()=>{polls++;return saved;},10000,()=>saved);
 expect(loop.savedRows()).toEqual(saved);loop.savedRows()[0]!.price=1;expect(saved[0]!.price).toBe(100);expect(polls).toBe(0);loop.close();
});

test('the caller clock keeps futures and the banner correct after first-page SSR',()=>{
 const previousDocument=(globalThis as any).document;setSystemTime(new Date('2026-10-22T05:40:00Z'));
 const classes={toggle(){}};const cell={textContent:'',classList:classes};
 const row={dataset:{priceSymbol:'^NDX',priceCurrency:'USD',priceFutures:'NQ=F',priceCloseDate:'2026-10-21',priceUnit:'points'},querySelectorAll:(s:string)=>s==='[data-price-change]'?[cell]:[]};
 const banner={hidden:true,textContent:'',classList:classes};
 const root={querySelectorAll:(s:string)=>s==='[data-price-symbol]'?[row]:s==='[data-market-overnight]'?[banner]:[],querySelector:()=>row};
 (globalThis as any).document={querySelector:()=>({textContent:JSON.stringify({data:{at:'2026-10-22T05:40:00Z'}})})};
 try{
  applyPrices([{symbol:'NQ=F',currency:'USD',price:29500,previousClose:30000,previousCloseDate:'2026-10-21',quoteDay:'2026-10-22',changePct:-1.6,at:'2026-10-22T05:40:00Z',source:'Yahoo',label:'Delayed'}],root,{timeZone:'Europe/Berlin',state:'US closed',phase:'premarket',sessionOpen:'2026-10-22T13:30:00Z',sessionClose:'2026-10-22T20:00:00Z'});
  expect(cell.textContent).toBe('−1.6%');expect(banner.hidden).toBe(false);expect(banner.textContent).toContain('07:40 Yahoo');
 }finally{(globalThis as any).document=previousDocument;setSystemTime();}
});
