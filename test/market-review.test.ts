import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import {expect,test,setSystemTime} from 'bun:test';
import {marketClock} from '../src/web/snapshot';
import {quoteAge,tapeSession} from '../web/js/market-tape.js';
import {priceLabel} from '../src/web/prices';
// @ts-expect-error Browser module has no build step.
import {applyPrices,pricePill} from '../web/js/site-prices.js';

test('all quote consumers share Live 90-second, Delayed 30-minute and futures 20-minute limits',()=>{
 const at='2026-10-27T12:00:00Z',p={symbol:'NQ=F',at,label:'Delayed'};
 expect(quoteAge(p,Date.parse(at)+20*60_000).current).toBe(true);
 expect(quoteAge({...p,label:'Synthetic'},Date.parse(at)+400*86_400_000)).toMatchObject({current:true,label:'Synthetic'});
 expect(quoteAge(p,Date.parse(at)+20*60_000+1).current).toBe(false);
 for(const symbol of ['FICX','BTC-USD','EURUSD=X']) {
  expect(quoteAge({...p,symbol},Date.parse(at)+30*60_000).current).toBe(true);
  expect(quoteAge({...p,symbol},Date.parse(at)+30*60_000+1).current).toBe(false);
 }
 expect(quoteAge({...p,at:'bad'},Date.parse(at)).current).toBe(false);
 expect(quoteAge(p,Date.parse(at)-5001).current).toBe(false);
 expect(quoteAge({...p,label:'Snapshot'},Date.parse(at)).current).toBe(false);
 expect(priceLabel('Yahoo',at,'2026-10-27T12:20:00.001Z',false,'NQ=F')).toBe('Snapshot');
 for(const [source,symbol] of [['IBKR','FICX'],['Coinbase','BTC-USD']]) {
  const live={symbol,at,label:'Live'},start=Date.parse(at);
  expect(quoteAge(live,start+90_000)).toMatchObject({current:true,label:'Live',maxAgeMs:90_000});
  expect(quoteAge(live,start+90_001).current).toBe(false);
  expect(priceLabel(source!,at,new Date(start+90_000).toISOString(),true,symbol)).toBe('Live');
  expect(priceLabel(source!,at,new Date(start+90_001).toISOString(),true,symbol)).toBe('Snapshot');
  expect(priceLabel(source!,at,new Date(start+5*60_000).toISOString(),true,symbol)).toBe('Snapshot');
  expect(pricePill([live],true,start+90_000)).toBe('Prices up to 2 min old');
  expect(pricePill([live],true,start+90_001)).toBe('Saved prices');
 }
 expect(quoteAge({...p,label:'Live'},Date.parse(at)+90_001)).toMatchObject({current:false,maxAgeMs:90_000});
});

test('an old phase flag cannot freeze an open tab across 27 October US boundaries',()=>{
 const before=marketClock('2026-10-27T13:00:00Z');
 expect(before.sessionOpen).toBe('2026-10-27T13:30:00.000Z'); // 14:30 Berlin in the DST gap.
 expect(before.sessionClose).toBe('2026-10-27T20:00:00.000Z');
 expect(tapeSession(before,new Date('2026-10-27T13:29:59Z')).header).toBe('Since close');
 expect(tapeSession(before,new Date('2026-10-27T13:30:00Z'))).toMatchObject({phase:'regular',regular:true,overnight:false,header:'Today'});
 const during=marketClock('2026-10-27T14:00:00Z');
 expect(tapeSession(during,new Date('2026-10-27T20:00:00Z'))).toMatchObject({phase:'after_hours',regular:false});
 expect(tapeSession(during,new Date('2026-10-29T14:00:00Z')).phase).toBe('unknown');
 expect(tapeSession({state:'US open',phase:'regular'},new Date('2026-10-27T14:00:00Z')).regular).toBe(false);
 const early=marketClock('2026-11-27T14:00:00Z');
 expect(early.sessionClose).toBe('2026-11-27T18:00:00.000Z');
 expect(tapeSession(early,new Date('2026-11-27T18:00:00Z')).regular).toBe(false);
 expect(marketClock('2026-11-26T14:00:00Z').sessionOpen).toBeNull();
});

function harness(){
 const classes=()=>({values:new Set<string>(),toggle(key:string,on:boolean){if(on)this.values.add(key);else this.values.delete(key);}});
 const cell={textContent:'',title:'',classList:classes()},banner={hidden:true,textContent:'',classList:classes()},header={textContent:''};
 const row={dataset:{priceSymbol:'^NDX',priceCurrency:'USD',priceFutures:'NQ=F',priceCloseDate:'2026-10-26',priceUnit:'points'},querySelectorAll:(s:string)=>s==='[data-price-change]'?[cell]:[]};
 const root={querySelectorAll:(s:string)=>s==='[data-price-symbol]'?[row]:s==='[data-market-overnight]'?[banner]:s==='[data-price-session-header]'?[header]:[],querySelector:()=>row};
 return {root,row,cell,banner,header};
}

test('quote dates and clocks both use Berlin across midnight and the 25 October offset change',()=>{
 const h=harness(),clock=marketClock('2026-10-27T12:00:00Z');
 const quote={symbol:'NQ=F',currency:'USD',price:29500,changePct:-1.6,quoteDay:'2026-10-27',source:'Yahoo',label:'Delayed'};
 try {
  setSystemTime(new Date('2026-10-27T12:00:00Z'));
  for(const [at,stamp] of [
   ['2026-10-22T23:55:00Z','23 Oct 01:55'],
   ['2026-10-25T00:55:00Z','25 Oct 02:55'], // UTC+2, before the clocks go back.
   ['2026-10-25T01:55:00Z','25 Oct 02:55'], // UTC+1, after the clocks go back.
   ['2026-10-25T23:55:00Z','26 Oct 00:55'],
   ['2026-10-22','22 Oct'], // Saved session dates remain date-only labels.
  ]) {
   applyPrices([{...quote,at}],h.root,clock);
   expect(h.cell.title).toBe(`Snapshot · Yahoo, delayed · ${stamp}`);
   expect(h.banner.textContent).toBe(`Before the US open · Nasdaq futures quote old (${stamp})`);
  }
 }finally{setSystemTime();}
});

test('a connected stream without a new tick ages the row and withdraws the overnight assertion',()=>{
 const h=harness(),clock=marketClock('2026-10-27T12:00:00Z');
 const p={symbol:'NQ=F',currency:'USD',price:29500,previousClose:30000,previousCloseDate:'2026-10-26',quoteDay:'2026-10-27',changePct:-1.6,at:'2026-10-27T12:00:00Z',source:'Yahoo',label:'Delayed'};
 try {
  setSystemTime(new Date('2026-10-27T12:19:59Z'));applyPrices([p],h.root,clock);
  expect(h.banner.textContent).toContain('−1.6%');expect(h.banner.classList.values.has('down')).toBe(true);
  // Connection is still open; the same unmodified observation is repainted by the timer.
  setSystemTime(new Date('2026-10-27T12:20:01Z'));applyPrices([p],h.root,clock);
  expect(h.banner.textContent).not.toContain('−1.6%');expect(h.banner.textContent).toContain('quote old');
  expect(h.banner.classList.values.has('down')).toBe(false);expect(h.banner.classList.values.has('dim')).toBe(true);
  expect(h.cell.classList.values.has('price-old')).toBe(true);expect(h.cell.title).toContain('27 Oct');
  expect(h.cell.textContent).toBe('−1.6%');expect(pricePill([p],true)).toBe('Saved prices');
 }finally{setSystemTime();}
});

test('the same Market DOM changes its heading and switches from futures to cash at the open',()=>{
 const h=harness(),clock=marketClock('2026-10-27T13:00:00Z');
 const quote={currency:'USD',price:100,previousClose:99,previousCloseDate:'2026-10-26',quoteDay:'2026-10-27',at:'2026-10-27T13:29:59Z',source:'Yahoo',label:'Delayed'};
 const rows=[{...quote,symbol:'NQ=F',changePct:-1.6},{...quote,symbol:'^NDX',changePct:.4}];
 try {
  setSystemTime(new Date('2026-10-27T13:29:59Z'));applyPrices(rows,h.root,clock);
  expect(h.header.textContent).toBe('Since close');expect(h.cell.textContent).toBe('−1.6%');
  setSystemTime(new Date('2026-10-27T13:30:01Z'));applyPrices(rows,h.root,clock);
  expect(h.header.textContent).toBe('Today');expect(h.cell.textContent).toBe('+0.40%');expect(h.banner.hidden).toBe(true);
 }finally{setSystemTime();}
});

test('/api/market-themes accepts GET only and stays provider-free',async()=>{
 const child=Bun.spawn([process.execPath,'run','test/fixtures/market-review-probe.ts'],{stdout:'pipe',stderr:'pipe'});
 const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 expect(stderr).toBe('');expect(code).toBe(0);
 expect(JSON.parse(stdout)).toEqual({methods:{GET:200,POST:405,PUT:405,PATCH:405,DELETE:405,HEAD:405,OPTIONS:405},external:0});
});
