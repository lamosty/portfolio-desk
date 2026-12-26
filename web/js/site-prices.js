import { fmtPrice, fmtSignedPct, shortDay } from './util.js';
import {formatLevel,bigMoveMultiple,tapeSession,quoteAge} from './market-tape.js';

const plainSource=s=>s==='ibkr-tws-historical-bars'?'IBKR closes':s==='Yahoo'?'Yahoo, delayed':s==='FRED'?'Fed data (FRED)':s==='Saved close'?'saved close':s==='IBKR'||s==='Coinbase'?s:'saved close';
const time=(at,timeZone)=>new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at));
const number=v=>typeof v==='number'&&Number.isFinite(v);
const nyDay=at=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York'}).format(new Date(at));
const quoteStamp=(p,timeZone)=>{
 if(!Number.isFinite(Date.parse(p?.at)))return 'time unavailable';
 // A saved close's date is a session label. A timestamp is an instant: both
 // halves of its visible stamp must use the same local calendar and clock.
 if(/^\d{4}-\d{2}-\d{2}$/.test(p.at))return shortDay(p.at);
 const day=new Intl.DateTimeFormat('en-GB',{timeZone,day:'numeric',month:'short'}).format(new Date(p.at));
 return `${day} ${time(p.at,timeZone)}`;
};
/** In-place updates keep row order, section dates and dated shapes. */
export function applyPrices(rows, root = document, clock) {
 const bySymbol = new Map(rows.map(p => [p.symbol, p])),sections=new Map();
 let snapshot;try{snapshot=JSON.parse(document.querySelector('#site-snapshot')?.textContent??'null')?.data;}catch{}
 const timeZone=(clock??snapshot?.clock)?.timeZone;
 const session=tapeSession(clock??snapshot?.clock??{});
 for(const header of root.querySelectorAll('[data-price-session-header]'))header.textContent=session.header;
 if(session.weekend)for(const stamp of root.querySelectorAll('[data-tape-group] [data-price-section]'))stamp.textContent='Markets closed for the weekend';
 for (const el of root.querySelectorAll('[data-price-symbol]')) {
  const tape=el.dataset.priceCloseDate!==undefined;
  const useFutures=tape&&session.overnight&&session.header==='Since close'&&el.dataset.priceFutures;
  const base=bySymbol.get(el.dataset.priceSymbol),p=useFutures?bySymbol.get(el.dataset.priceFutures):base;
  if(base&&(!el.dataset.priceCurrency||el.dataset.priceCurrency===base.currency)){
   for(const value of el.querySelectorAll('[data-price-value]')){
    if(el.dataset.priceKind==='fund'||el.dataset.priceUnit==='fund')continue;
    value.textContent=el.dataset.priceUnit?formatLevel(base.price,{kind:'real',unit:el.dataset.priceUnit,decimals:Number(el.dataset.priceDecimals??2)}):fmtPrice(base.price);
    const age=quoteAge(base);value.classList.toggle('price-old',!age.current);value.title=`${age.label} · ${quoteStamp(base,timeZone)} · ${plainSource(base.source)}`;
    if(value.closest?.('td'))value.closest('td').dataset.sort=String(base.price);
   }
  }
  if(tape&&session.weekend)el.querySelectorAll('[data-price-change]').forEach(v=>{v.textContent='';});
  if (!p || el.dataset.priceCurrency && el.dataset.priceCurrency !== p.currency) continue;
  const age=quoteAge(p),label=age.label;
  const caption = `${label} · ${plainSource(p.source)} · ${quoteStamp(p,timeZone)}`;
  let move=p.changePct;
  // Outside the tape, a saved or stale row's move is an earlier session's. Only a
  // current quote from today replaces the server's move, which may be the broker's own mark.
  if(tape){
   const saved=el.dataset.priceCloseDate,day=p.quoteDay??new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York'}).format(new Date(p.at));
   // Settlement changes and cash-index changes are distinct instruments. Require
   // the settlement's date to match the shown cash close before comparing them.
   if(session.weekend||p.basisMismatch||saved&&day<=saved||saved&&p.previousCloseDate&&p.previousCloseDate!==saved)move=undefined;
   if(el.dataset.priceUnit==='yield')move=number(p.previousClose)?p.price-p.previousClose:undefined;
   if(session.weekend||saved&&day<=saved)move=undefined;
   // The first page's own words for a row without a quote from today (its close day, or its fund's
   // move) stand until a quote from today arrives.
   const keep=el.dataset.priceKeepMove==='close'||el.dataset.priceKeepMove!==undefined&&day!==nyDay(Date.now());
   if(!keep)el.querySelectorAll('[data-price-change]').forEach(value=>{
    const multiple=bigMoveMultiple(move,JSON.parse(el.dataset.priceUsual||'[]'));
    value.textContent=session.weekend||saved&&day<=saved?'':number(move)?el.dataset.priceUnit==='yield'?`${move>=0?'+':''}${move.toFixed(2)} pt`:fmtSignedPct(move):'—';
    if(multiple&&value.ownerDocument){const dot=value.ownerDocument.createElement('i');dot.className='big-move';dot.title=`About ${Math.round(multiple)}× its usual daily move`;value.prepend(dot);}
    value.classList.toggle('up',move>0);value.classList.toggle('down',move<0);value.classList.toggle('price-old',!age.current);value.title=caption;
    if(value.closest?.('td'))value.closest('td').dataset.sort=number(move)?String(move):'';
   });
   const section=el.closest?.('[data-tape-group],.market-section,[data-price-group]');
   if(section){if(!sections.has(section))sections.set(section,[]);sections.get(section).push({el,p,label,caption,current:age.current});}
  }else for(const value of el.querySelectorAll('[data-price-change]')){
   // The move is replaced only by a current quote from today; a quote past its age still dims it.
   // A narrow column names its decimals, so a live move never outgrows the one it replaces.
   if(age.current&&(p.quoteDay??nyDay(p.at))===nyDay(Date.now())){value.textContent=fmtSignedPct(move,value.dataset?.priceDigits?Number(value.dataset.priceDigits):undefined);value.classList.toggle('up',move>0);value.classList.toggle('down',move<0);}
   value.classList.toggle('price-old',!age.current);value.title=caption;
  }
  for (const value of el.querySelectorAll('[data-price-label]')) { value.textContent = caption; value.title = `${caption} · ${p.at}`; }
  for (const value of el.querySelectorAll('[data-price-distance]')) {
   if(!value.dataset.priceDistance)continue;
   const level = Number(value.dataset.priceDistance);
   value.textContent = `${Math.abs(level / p.price * 100 - 100).toFixed(1)}% away`;
  }
 }
 for(const [section,observations] of sections){
  const stamp=section.querySelector('[data-price-section]');if(!stamp)continue;
  const counts=new Map();for(const o of observations){const key=`${o.label}/${plainSource(o.p.source)}`;counts.set(key,(counts.get(key)??0)+1);}
  const dominant=[...counts].sort((a,b)=>b[1]-a[1])[0][0],usual=observations.filter(o=>`${o.label}/${plainSource(o.p.source)}`===dominant).sort((a,b)=>b.p.at.localeCompare(a.p.at))[0];
  const saved=[...section.querySelectorAll('[data-price-close-date]')].map(e=>e.dataset.priceCloseDate).filter(Boolean).sort().at(-1);
  const without=[...section.querySelectorAll('[data-price-symbol]')].filter(e=>!e.querySelector('[data-price-value]')?.textContent?.match(/\d/)&&e.dataset.priceUnit!=='fund').length;
  stamp.textContent=session.weekend?`Markets closed for the weekend · close ${shortDay(saved)}`:`Close ${shortDay(saved)} · ${usual.current?`${plainSource(usual.p.source)} ${time(usual.p.at,timeZone)}`:`Last quote ${quoteStamp(usual.p,timeZone)}, ${plainSource(usual.p.source)}`}${without?`; ${without} without a price`:''}`;
  stamp.title=`${stamp.textContent}. `+'20 days and shapes use saved fund closes where available; VIX uses Fed data, other real-only rows use Yahoo daily closes.';
  for(const o of observations){const dot=o.el.querySelector('[data-price-exception]');if(!dot)continue;const differing=!o.current||`${o.label}/${plainSource(o.p.source)}`!==dominant||o.p.basisMismatch||o.el.dataset.priceCloseDate&&o.el.dataset.priceCloseDate!==saved;dot.hidden=!differing;dot.title=o.p.basisMismatch?'Previous settlement differs from the shown saved close; since close is unavailable.':o.label==='Snapshot'?`No new price since ${quoteStamp(o.p,timeZone)}; ${plainSource(o.p.source)}`:o.caption;}
 }
 for(const banner of root.querySelectorAll('[data-market-overnight]')){
  const p=bySymbol.get('NQ=F');banner.hidden=!session.overnight||p?.label==='Synthetic';
  if(banner.hidden)continue;
  const close=root.querySelector?.('[data-price-symbol="^NDX"]')?.dataset.priceCloseDate;
  const usable=p&&quoteAge(p).current&&!p.basisMismatch&&(!close||p.quoteDay>close)&&(!close||!p.previousCloseDate||p.previousCloseDate===close);
  const move=usable?p.changePct:undefined;banner.textContent=usable?`Before the US open · Nasdaq futures ${fmtSignedPct(move)} since the previous settlement · ${time(p.at,timeZone)} ${plainSource(p.source)}`:p&&!quoteAge(p).current?`Before the US open · Nasdaq futures quote old (${quoteStamp(p,timeZone)})`:'Before the US open · Nasdaq futures awaiting a new quote';
  banner.classList.toggle('up',move>=1);banner.classList.toggle('down',move<=-1);banner.classList.toggle('dim',!number(move)||Math.abs(move)<1);
 }
}
/** The top bar says in words how old the current prices are; a closed market's number shows its own time. */
export function pricePill(rows, connected, now = Date.now()) {
 const fresh = connected ? rows.filter(p => p.label!=='Synthetic'&&quoteAge(p,now).current) : [];
 if (!fresh.length) return 'Saved prices';
 const minutes = Math.ceil(Math.max(...fresh.map(p => quoteAge(p,now).ageMs ?? 0)) / 60_000);
 const age = minutes <= 1 ? 'up to date' : `up to ${minutes} min old`;
 return fresh.length === rows.length ? `Prices ${age}` : `${fresh.length} of ${rows.length} prices ${age}`;
}
