import { html, raw, arr, fmtPct, fmtSignedPct, fmtPrice, shortDay, ageWord, humanize, maskAmounts, maskAmountsHtml, recordingView } from './util.js';
import { maskMarkdown } from './markdown.js';
import { changeWindow } from './site-time.js';
import { applyPrices, pricePill } from './site-prices.js';
import { tapeSession } from './market-tape.js';
import { returnSelection } from './site-returns.js';
import { createAsk } from './site-ask.js';
import { renderPortfolio, renderCompany, changesView, performanceView } from './site-view.js';
import { mountFirstPage } from './first.js';
import { sparkline, scrubChart, priceChart } from './charts.js';
const $ = selector => document.querySelector(selector);
const routes = [['now','Now','What changed · the call · next','M3 12h4l3-8 4 16 3-8h4'],['portfolio','Portfolio','Your holdings and returns','M4 20V10h4v10M10 20V4h4v16M16 20v-7h4v7'],['plan','Plan','Steps · watches · calendar','M5 5h14v15H5zM8 2v6M16 2v6M5 10h14'],['market','Market','House view · sectors · X','M3 18l5-7 5 3 8-11'],['ideas','Ideas','Odds · your choice · record','M9 18h6M9 21h6M8 14a7 7 0 1 1 8 0l-1 3H9z']];
const icon = path => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const snapshotNode = $('#site-snapshot');
let snapshot = snapshotNode ? JSON.parse(snapshotNode.textContent).data : null;
let snapshotMeta = snapshotNode ? JSON.parse(snapshotNode.textContent).meta : null;
// The Now screen is the first page (first.js). The root HTML carries its data (meta.firstPage); other
// entry paths read /api/first. /api/now stays the source for Portfolio, the clock and the menu.
let first = null, firstMount = null, firstLoading = null;
if(snapshotMeta?.firstPage){first=snapshot?.unavailable?null:snapshot;snapshot=null;}
let painted = null;
let priceStream = null, priceRows = [], priceConnected = false;
function selectReturns() { try { if(snapshot?.performance) snapshot.performance=returnSelection(snapshot.performance,localStorage); } catch {} }
selectReturns();
// The newest session clock either reading carries: the first page reads every minute, /api/now once.
// It is kept in snapshot.clock too, so pages rendered from the snapshot (Market) use it.
function sessionClock() { const time=c=>Date.parse(c?.at)||0, newest=[first?.clock,snapshot?.clock].filter(Boolean).sort((a,b)=>time(b)-time(a))[0]; if(snapshot&&newest)snapshot.clock=newest; return newest; }
function paintPrices() { const rows=priceConnected ? priceRows : priceRows.map(p=>({...p,label:'Snapshot'})), clock=sessionClock(); applyPrices(rows,document,clock); firstMount?.applyPrices(rows,clock); }
function connectPrices() {
 if(priceStream || !(snapshot || first))return;
 priceStream=new EventSource('/api/prices');
 priceStream.onmessage=e=>{try{const rows=JSON.parse(e.data);if(!Array.isArray(rows))return;priceRows=rows;priceConnected=true;paintPrices();age();}catch{}};
 priceStream.onerror=()=>{priceConnected=false;paintPrices();age();fetch('/auth/session',{cache:'no-store'}).then(async r=>{if(r.status===401||r.status===403){await clearPrivateView();location.assign('/login');}}).catch(()=>{});};
}
function closePrices() {priceStream?.close();priceStream=null;priceConnected=false;}
window.addEventListener('pagehide',closePrices);
window.addEventListener('pageshow',connectPrices);
// Recording view: ?view=recording turns it on for six hours and ?view=normal turns it off; the reload
// lets the server mask its first paint too. Everything drawn later is masked as it appears.
const viewSwitch = new URLSearchParams(location.search).get('view');
if (viewSwitch === 'recording' || viewSwitch === 'normal') {
 document.cookie = `oml-view=${viewSwitch === 'recording' ? 'recording' : ''}; Path=/; Max-Age=${viewSwitch === 'recording' ? 21600 : 0}; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`;
 location.replace(location.pathname);
}
const recording = recordingView(document.cookie);
if (recording) { document.body.classList.add('recording'); maskMarkdown(maskAmountsHtml); }
function maskWithin(node) {
 const fix = n => { if (n.nodeType === 3) { const v = maskAmounts(n.nodeValue); if (v !== n.nodeValue) n.nodeValue = v; }
  else if (n.nodeType === 1) for (const a of ['title', 'aria-label']) { const old = n.getAttribute(a); if (old != null) { const v = maskAmounts(old); if (v !== old) n.setAttribute(a, v); } } };
 fix(node);
 if (node.nodeType !== 1) return;
 const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
 while (walk.nextNode()) fix(walk.currentNode);
}
if (recording) {
 maskWithin(document.body);
 new MutationObserver(list => { for (const m of list) m.type === 'childList' ? m.addedNodes.forEach(maskWithin) : maskWithin(m.target); })
  .observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'aria-label'] });
}
let generation = 0, previousFocus = null, opened = false, company = null;
let lastVisit; try { lastVisit = localStorage.getItem('oml-last-visit'); } catch {}
const started = new Date().toISOString();
try { localStorage.setItem('oml-last-visit', started); document.cookie=`oml-last-visit=${encodeURIComponent(started)}; Path=/; SameSite=Strict${location.protocol === 'https:' ? '; Secure' : ''}`; } catch {}
let since = lastVisit || new Date(Date.now()-864e5).toISOString();
function age() {
 const pill=$('.snapshot');
 pill.textContent = `${navigator.onLine ? pricePill(priceRows,priceConnected) : 'Offline'}${snapshotMeta?.demo ? ' · Demo' : ''}`;
 pill.classList.toggle('offline',!navigator.onLine);
 pill.title=priceRows.length?'Prices show their source and observation time beside each number.':'Saved account view; waiting for price coverage.';
 paintPrices();
 const date=new Intl.DateTimeFormat('en-GB',{timeZone:sessionClock()?.timeZone,weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
 // The phase is worked out from the clock's session instants against now, so it turns at the open and close.
 const clock=sessionClock(), session=clock?tapeSession(clock):null, next=Date.parse(session?.phase==='premarket'?clock.sessionOpen:clock?.nextOpen);
 const state=!session||session.phase==='unknown'?'US session unavailable':session.regular?'US open':'US closed';
 $('#clock').innerHTML=String(html`<b>${date}</b><br>${state}${!session?.regular && next>Date.now() ? ` · opens ${new Intl.DateTimeFormat('en-GB',{timeZone:sessionClock()?.timeZone,weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(next))}` : ''}`);
}
async function api(path) {
 const r=await fetch(path,{cache:'no-store',headers:{Accept:'application/json'}});
 if(r.status===401 || r.status===403) { await clearPrivateView(); location.assign('/login'); throw Error('Sign in again.'); }
 if(!r.ok) throw Error('This saved view could not be read.');
 const payload=await r.json(); if(payload.data?.unavailable) throw Error(payload.data.reason ?? 'Saved view unavailable.');
 return payload;
}
async function clearPrivateView() {
 ask.close();
 closePrices(); priceRows=[]; snapshot=null; company=null; snapshotNode?.remove();
 firstMount?.dispose(); firstMount=null; first=null;
 $('#main').replaceChildren(); $('#panel').replaceChildren();
 navigator.serviceWorker?.controller?.postMessage({type:'clear'});
}
function nav(active) {
 $('#side').innerHTML=String(html`<a class="brand" href="/#now" aria-label="Portfolio Desk"><span><span aria-hidden="true">∿ </span>Portfolio Desk</span><span class="brand-line">AI portfolio management you run yourself. The agents research and size every idea; you decide every trade.</span></a>${routes.map(([id,title,sub])=>html`<a class="tab" href="/#${id}" ${active===id ? raw('aria-current="page"') : ''}><span class="t">${title}</span><span class="s">${sub}</span></a>`)}<div class="sep"></div><a class="tab" href="/book"><span class="t">The Book</span><span class="s">Weekly page and archive</span></a><a class="tab" href="/desk"><span class="t">The desk</span><span class="s">Sources and freshness</span></a><button data-menu><span class="t">Appearance and mode</span></button><button class="askbtn" data-ask ${snapshotMeta?.demo?raw('disabled title="Ask is off in demo mode"'):''}><span class="t">Ask the desk${snapshotMeta?.demo?' · off in demo':''}</span></button>`);
 const tabs=routes.map(([id,title,,path])=>html`<a class="tab" href="/#${id}" ${active===id ? raw('aria-current="page"') : ''}>${icon(path)}<span>${title}</span></a>`);
 tabs.splice(2,0,html`<button class="tab ask" data-ask ${snapshotMeta?.demo?raw('disabled title="Ask is off in demo mode"'):''} aria-label="Ask the desk"><span class="bub">${icon('M4 4h16v12H9l-5 4z')}</span><span>Ask</span></button>`);
 $('#tabbar').innerHTML=String(html`${tabs}`);
}
function charts(root = document) {
 if(!snapshot || root.dataset?.chartsAt===snapshot.at) return;
 if(root.dataset)root.dataset.chartsAt=snapshot.at;
 for(const el of root.querySelectorAll('[data-chart="performance"]')) scrubChart(el,{rows:arr(snapshot.performance?.history),series:[{key:'portfolioPct',label:'Your portfolio',color:'var(--accent)'},{key:'benchmarkPct',label:'Nasdaq 100',color:'var(--s2)'}],format:fmtSignedPct,label:'Return with deposits and withdrawals taken out against Nasdaq 100'});
 for(const el of root.querySelectorAll('[data-spark]')) {
 const h=snapshot.holdings.find(h=>h.symbol===el.dataset.spark), rows=arr(h?.bars).slice(-30);
 el.innerHTML=String(sparkline(rows.map(r=>r.close),{width:54,height:22,color:h?.chg1d<0?'var(--down)':'var(--up)',label:rows.length?`Closes through ${shortDay(rows.at(-1).date)}`:'No saved closing history'}));
 }
}
function showSheet(markup,label) {
 if(!$('#sheet').classList.contains('on')) previousFocus=document.activeElement;
 $('#panel').innerHTML=String(markup); $('#sheet').classList.add('on'); $('#sheet').setAttribute('aria-label',label);
 $('#main').inert=true; $('#side').inert=true; $('#tabbar').inert=true; $('.top').inert=true;
 document.body.style.overflow='hidden'; $('#panel').focus();
}
const ask=createAsk({panel:$('#panel'),show:showSheet,isDemo:()=>snapshotMeta?.demo===true,unauthorized:()=>{void clearPrivateView().then(()=>location.assign('/login'));}});
function hideSheet() {
 $('#sheet').classList.remove('on'); $('#panel').replaceChildren(); company=null;
 for(const el of [$('#main'),$('#side'),$('#tabbar'),$('.top')]) el.inert=false;
 document.body.style.overflow=''; if(previousFocus?.isConnected) previousFocus.focus();
}
function closeSheet() {
 if(ask.isOpen){ask.close();void route();return;}
 if(opened) { opened=false; history.back(); } else { history.replaceState({},'',`/#${activeRoute()}`); hideSheet(); }
}
const activeRoute=()=>routes.some(r=>`#${r[0]}`===location.hash) ? location.hash.slice(1) : 'now';
async function route() {
 const token=++generation, active=activeRoute(); nav(active);
 for(const [id] of routes) $(`#s-${id}`).classList.toggle('on',id===active);
 document.title=`${routes.find(r=>r[0]===active)[1]} · Portfolio Desk`;
 if(snapshot && painted!==snapshot) {
  painted=snapshot;
  delete $('#s-portfolio').dataset.chartsAt;
  $('#s-portfolio').innerHTML=String(renderPortfolio(snapshot));
 }
 void nowPage();
 if(snapshot && active!=='now')charts($(`#s-${active}`));
 if(['plan','market','ideas'].includes(active) && (location.pathname==='/' || !$(`#s-${active}`).children.length)) {
   const { renderPage }=await import('./site-pages.js'); if(token!==generation)return;
   await renderPage(active,$(`#s-${active}`),snapshot,api); if(token!==generation)return;
 }
 if(ask.isOpen){paintPrices();age();return;}
 const match=location.pathname.match(/^\/co\/([A-Za-z0-9][A-Za-z0-9._-]{0,19})$/);
 if(match) {
   showSheet(html`<div class="grab"><h3>Company</h3><button class="close" data-close aria-label="Close">×</button></div><p class="empty">Reading the saved company view…</p>`,'Company');
   try {
     const payload=await api(`/api/company/${encodeURIComponent(match[1])}`); if(token!==generation)return;
     company=payload.data; showSheet(renderCompany(company),company.name??company.symbol);
     if(company.bars?.length) priceChart($('[data-chart="company"]'),{bars:company.bars, symbol:company.symbol,
       lines:[...arr(company.watches).filter(w=>['below','above'].includes(w.op)).map(w=>({price:w.level,kind:'support',tag:'Watch',label:w.note})),...arr(company.puts).map(h=>({price:h.option.strike,kind:'support',tag:'Put',label:'Put strike'}))]});
     const earning=company.earnings; const rows=arr(earning?.upcoming ?? earning?.rows ?? earning?.earnings ?? earning?.next);
     $('[data-company-earnings]').innerHTML=String(html`${rows.length?rows.map(e=>html`<p>${shortDay(e.reportDate??e.date)} · ${e.dateConfirmation?'Issuer confirmed':'Provider estimate'} ${e.reportTime??e.time??''}${e.dateConfirmation?.issuerTime?` · ${e.dateConfirmation.issuerTime} ${e.dateConfirmation.issuerTimeZone??''}`:''}${e.dateConfirmation?.sourceUrl?html` <a href="${e.dateConfirmation.sourceUrl}" target="_blank" rel="noopener noreferrer">Issuer source ↗</a>`:''}${e.providerDate&&e.providerDate.reportDate!==e.reportDate?html`<span class="sub"> · Provider listed ${shortDay(e.providerDate.reportDate)}</span>`:''}</p>`):html`<p class="empty">No saved upcoming results date.</p>`}`);
   } catch(e) { if(token===generation) showSheet(html`<div class="grab"><h3>Company</h3><button class="close" data-close aria-label="Close">×</button></div><p class="error">${e.message}</p>`,'Company'); }
 } else if(['/book','/desk','/watching'].includes(location.pathname)) {
   const { renderSheet }=await import('./site-pages.js'); if(token!==generation)return;
   // The watchers page opens at once from the first page's newest reading, then reads a fresh one.
   await renderSheet(location.pathname,(markup,label)=>{if(token===generation&&!ask.isOpen)showSheet(markup,label);},location.pathname==='/watching'?first??snapshot:snapshot,api);
 } else hideSheet();
 if(active==='portfolio') heldThemes(token);
 if(snapshotMeta?.demo)document.querySelectorAll('[data-ask],[data-ask-card],[data-ask-question],[data-ask-note]').forEach(b=>{b.disabled=true;b.title='Ask is off in demo mode';});
 paintPrices();age();
}
async function nowPage() {
 if(!first){
  firstLoading??=api('/api/first').then(p=>{first=p.data;}).catch(e=>{if(!first)$('#s-now').textContent=e.message;}).finally(()=>{firstLoading=null;});
  await firstLoading;
 }
 if(!first || firstMount)return;
 // Mounting reuses the server-rendered markup; a hidden screen refits when it is shown.
 // Each successful read brings a newer session clock; the top line and every price repaint use it.
 firstMount=mountFirstPage($('#s-now'),first,{recording,onRead:next=>{first=next;age();}});
 if(snapshotMeta?.demo)$('#s-now').querySelectorAll('[data-ask-question]').forEach(b=>{b.disabled=true;b.title='Ask is off in demo mode';});
 paintPrices();
}
async function heldThemes(token) {
 try { const {data}=await api('/api/market'); if(token!==generation)return;
 const rows=arr(data.sectors?.themes??data.sectors?.rows).filter(r=>(r.heldWeightPct??r.heldWeight??0)>=5);
 $('#portfolio-themes').innerHTML=String(rows.length?html`<p class="sub">Themes can overlap; their weights do not add to a total.</p>${rows.map(r=>html`<div class="row r-watch"><span>${r.name??r.theme}</span><span class="num">${fmtPct(r.heldWeightPct??r.heldWeight,1)} · ${fmtSignedPct(r.chg20d??r.median20d)}</span></div>`)}`:html`<p class="empty">No themes with at least 5% of the portfolio in this snapshot.</p>`);
 }catch { if(token===generation && $('#portfolio-themes'))$('#portfolio-themes').textContent='Held theme history is not available in this snapshot.'; }
}
function menu() {
 showSheet(html`<div class="grab"><h3>Your desk</h3><button class="close" data-close aria-label="Close menu">×</button></div><div class="menu-list"><a class="row" href="/book">The Book</a><a class="row" href="/desk">The desk</a><button data-theme-toggle>Light / dark</button><div class="row">Owner mode: ${humanize(snapshot?.ownerMode?.mode??'normal')}${snapshot?.ownerMode?.until?` until ${shortDay(snapshot.ownerMode.until)}`:''}</div><button data-signout>Sign out</button></div>`,'Menu');
}
document.addEventListener('click',async e=>{
 const target=e.target.closest('a,button');
 if(e.target===$('#sheet')) {closeSheet();return;}
 if(!target)return;
 if(target.matches('[data-ask],[data-ask-card],[data-ask-question],[data-ask-note]')) {
  if(snapshotMeta?.demo)return;
  const page=location.pathname==='/'?`/#${activeRoute()}`:location.pathname;
  const context={page};
  if(target.dataset.askQuestion)context.question=target.dataset.askQuestion;
  if(target.dataset.askCard)context.cardAt=target.dataset.askCard;
  const note=target.dataset.askNote??(page==='/desk'?new URLSearchParams(location.search).get('note'):null);
  if(note)context.note=note.replace(/^notes\//,'');
  const about=target.dataset.askTitle??(context.question?'Plan · waiting on you':context.cardAt?`${target.dataset.askSymbol} · odds card`:company?.name??company?.symbol??(page==='/'?'Now':page.replace(/^\/#?/,'')));
  void ask.open({context,about,answer:target.dataset.askAnswer});return;
 }
 if(target.matches('[data-close]')) {closeSheet();return;}
 if(target.matches('[data-menu]')) {menu();return;}
 if(target.matches('[data-theme-toggle]')) {const theme=getComputedStyle(document.documentElement).colorScheme==='dark'?'light':'dark';document.documentElement.dataset.theme=theme;try{localStorage.setItem('oml-theme',theme);}catch{}return;}
 if(target.matches('[data-signout]')) {try{const r=await fetch('/auth/session',{cache:'no-store'}),s=await r.json();await fetch('/auth/logout',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':s.csrfToken},body:'{}'});}finally{await clearPrivateView();location.assign('/login');}return;}
 if(target.matches('[data-return-currency],[data-return-window]')) {
 try {if(target.dataset.returnCurrency)localStorage.setItem('oml-return-currency',target.dataset.returnCurrency);if(target.dataset.returnWindow)localStorage.setItem('oml-return-window',target.dataset.returnWindow);}catch{}
 const currency=target.dataset.returnCurrency??snapshot?.performance?.selectedCurrency??'EUR', window=target.dataset.returnWindow??snapshot?.performance?.selectedWindow??'start';
 const selected=snapshot?.performance?.variants?.[currency]?.[window];
 if(selected) {
  snapshot.performance={...selected,chosenStart:snapshot.performance.chosenStart,variants:snapshot.performance.variants,selectedCurrency:currency,selectedWindow:window};
  for(const el of document.querySelectorAll('[data-performance]')) {el.innerHTML=String(performanceView(snapshot.performance,!!el.closest('#s-portfolio')));scrubChart(el.querySelector('[data-chart="performance"]'),{rows:snapshot.performance.history,series:[{key:'portfolioPct',label:'Your portfolio',color:'var(--accent)'},{key:'benchmarkPct',label:'Nasdaq 100',color:'var(--s2)'}],format:fmtSignedPct,label:'Return with deposits and withdrawals taken out against Nasdaq 100'});}
  for(const el of document.querySelectorAll('[data-return-today]'))el.textContent=fmtSignedPct(snapshot.performance.todayPct);
 }
 return;
 }
 if(target.matches('[data-more-changes]')) {$('#changes').innerHTML=String(changesView(snapshot.changes,snapshot.plan,true));return;}
 if(target.matches('[data-since]')) {
 const mode=target.dataset.since;
 since=changeWindow(mode,lastVisit,Date.now(),sessionClock()?.timeZone);
 try {const payload=await api(`/api/now?since=${encodeURIComponent(since)}`); snapshot.changes=payload.data.changes;$('#changes').innerHTML=String(changesView(snapshot.changes,snapshot.plan));document.querySelectorAll('[data-since]').forEach(b=>b.setAttribute('aria-pressed',String(b===target)));}catch(e){$('#changes').textContent=e.message;}
 return;
 }
 if(target.tagName==='A' && !e.metaKey && !e.ctrlKey && !e.shiftKey && target.target!=='_blank') {
 const u=new URL(target.href); if(u.origin!==location.origin || !(/^\/(co\/[A-Za-z0-9._-]+|book|desk|watching)?$/.test(u.pathname)))return;
 e.preventDefault(); opened=u.pathname!=='/'; history.pushState({},'',u.pathname+u.search+u.hash); route(); if(!opened)window.scrollTo(0,0);
 }
});
let returnRequest = 0;
async function loadReturnStart(start) {
 const request=++returnRequest;
 try {
  const payload=await api(`/api/returns?start=${encodeURIComponent(start)}`);
  if(request!==returnRequest||!snapshot)return;
  snapshot={...snapshot,performance:payload.data};selectReturns();await route();
 }catch(e) {for(const input of document.querySelectorAll('[data-return-start]'))input.setCustomValidity(e.message);}
}
document.addEventListener('change',e=>{
 if(!e.target.matches('[data-return-start]')||!e.target.value)return;
 const start=e.target.value;e.target.setCustomValidity('');
 if(!e.target.reportValidity())return;
 try{localStorage.setItem('oml-return-start-date',start);}catch{}
 void loadReturnStart(start);
});
document.addEventListener('keydown',e=>{if(!$('#sheet').classList.contains('on'))return;if(e.key==='Escape'){closeSheet();return;}if(e.key==='Tab'){const nodes=[...$('#panel').querySelectorAll('a,button:not([disabled]),input,textarea,[tabindex="0"]')];if(!nodes.length){e.preventDefault();return;}const first=nodes[0],last=nodes.at(-1);if(e.shiftKey&&(document.activeElement===first||document.activeElement===$('#panel'))){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}});
window.addEventListener('popstate',()=>{ask.close();opened=false;route();});
window.addEventListener('hashchange',()=>{ask.close();route();});
window.addEventListener('offline',age);window.addEventListener('online',()=>{age();refresh();});
async function refresh(){try{const payload=await api(`/api/now?since=${encodeURIComponent(since)}`);snapshot=payload.data;snapshotMeta=payload.meta;selectReturns();connectPrices();await route();try{const saved=localStorage.getItem('oml-return-start-date');if(saved&&saved!==snapshot.performance?.chosenStart)void loadReturnStart(saved);}catch{}}catch(e){if(!snapshot)$('#s-portfolio').textContent=e.message;age();}}
if(snapshot || first){route();connectPrices();}
if(!snapshot || lastVisit)refresh();
try {const saved=localStorage.getItem('oml-return-start-date');if(saved)void loadReturnStart(saved);}catch{}
setInterval(age,30000);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
