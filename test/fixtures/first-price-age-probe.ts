import {strict as assert} from 'node:assert';
import {marketClock} from '../../src/web/snapshot';
// @ts-expect-error No-build browser module.
import {mountFirstPage} from '../../web/js/first.js';

// All browser globals and chart-module state belong to this disposable process.
{
 const at='2026-10-27T14:00:00Z',clock=marketClock(at);
 const cell=()=>({textContent:'',title:'',classList:{values:new Set<string>(),toggle(key:string,on:boolean){if(on)this.values.add(key);else this.values.delete(key);}}});
 const makeRow=(symbol:string,tape:boolean)=>{
  const change=cell(),level=cell();
  return {change,level,dataset:{priceSymbol:symbol,priceCurrency:'USD',...(tape?{priceCloseDate:'2026-10-26',priceUnit:'usd'}:{})},
   querySelectorAll:(s:string)=>s==='[data-price-change]'?[change]:s==='[data-price-value]'?[level]:[]};
 };
 const holding=makeRow('FICX',false),tape=makeRow('BTC-USD',true),elements=[holding,tape];
 const root={querySelector:(s:string)=>s==='[data-first-page]'?{}:null,
  querySelectorAll:(s:string)=>s==='[data-price-symbol]'?elements:elements.filter(e=>s===`[data-price-symbol="${e.dataset.priceSymbol}"]`),
  addEventListener(){},removeEventListener(){}};
 let chartListeners=0;
 const globals={document:{hidden:false,querySelector:()=>null,addEventListener(){},removeEventListener(){}},
  window:{addEventListener(){chartListeners++;}},
  matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),
  ResizeObserver:class {observe(){}disconnect(){}},requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{},CSS:{escape:(s:string)=>s}};
 const savedNow=Date.now;
 let mount:any;
 try {
  for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  Date.now=()=>Date.parse(at);
  // Resolve the browser-only module while window/document exist. The mount's
  // own import then shares this fulfilled module promise.
  // @ts-expect-error No-build browser module.
  await import('../../web/js/first-charts.js');
  mount=mountFirstPage(root,{at,clock},{refreshUrl:null});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(chartListeners,1);
  const prices=[{symbol:'FICX',source:'IBKR'},{symbol:'BTC-USD',source:'Coinbase'}].map(p=>({...p,currency:'USD',price:100,changePct:1,at,label:'Live',quoteDay:'2026-10-27'}));
  Date.now=()=>Date.parse(at)+90_000;mount.applyPrices(prices,clock);
  for(const e of elements){
   assert.equal(e.change.classList.values.has('first-price-old'),false);
   assert.equal(e.change.classList.values.has('price-old'),false);
   assert.match(e.change.title,/^Live/);
  }
  // The stream stays connected; neither source supplies another observation.
  Date.now=()=>Date.parse(at)+90_001;mount.applyPrices(prices,clock);
  for(const e of elements){
   assert.equal(e.change.classList.values.has('first-price-old'),true);
   assert.equal(e.change.classList.values.has('price-old'),true);
   assert.equal(e.level.classList.values.has('price-old'),true);
   assert.match(e.change.title,/^Snapshot/);
   assert.match(e.change.title,/no newer price/);
   assert.match(e.level.title,/27 Oct/);
  }
 } finally {
  mount?.dispose();Date.now=savedNow;
  await new Promise(resolve=>setImmediate(resolve));
 }
 console.log(JSON.stringify({checked:elements.length,chartReady:true}));
}
