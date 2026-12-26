import {tapeGroups,giantsTable,breadthStrip,themesTable,ratesTable,leadershipTable,datedSection,bindMarketTables} from './market-tables.js';
import { html, raw, arr, isNum, fmtPct, fmtNum, fmtPrice, fmtSignedPct, fmtPp, shortDay, humanize, ageWord } from './util.js';
import { section, fact, md, empty, watchesView, calendarView, xView, betCardView, proseWithoutFences, watchingView } from './site-view.js';
import { scrubChart, sparkline } from './charts.js';
const pct = v => fmtPct(v,1);
const moveClass = v => v > 0 ? 'up' : v < 0 ? 'down' : '';
const para = text => html`<div class="prose">${md(proseWithoutFences(text))}</div>`;
const shortProse = (text,n=3) => proseWithoutFences(text).split(/\n\s*\n/).filter(p=>p.trim()&&!p.startsWith('#')).slice(0,n).join('\n\n');
const row = (label,value,sub='') => html`<div class="row r-watch"><div><div class="name">${label}</div>${sub?html`<div class="sub">${sub}</div>`:''}</div><div class="num" style="text-align:right">${value}</div></div>`;
const loaded = new WeakMap();
const marketReads = new WeakMap();
export async function renderPage(name,el,s,api) {
 const token={};loaded.set(el,token);
 const titles={plan:'Plan',market:'Market',ideas:'Ideas'};
 const previous=name==='market'?marketReads.get(el):null;
 if(previous)renderMarket(el,previous.market,previous.book,previous.strength,s);
 else el.innerHTML=String(html`<h1 class="site-title">${titles[name]}</h1><p class="empty">Reading saved evidence…</p>`);
 try {
  if(name==='plan') {
   const {data}=await api('/api/plan'); if(loaded.get(el)!==token)return;
   renderPlan(el,data,s);
  } else if(name==='market') {
   const reads={market:previous?.market??null,book:previous?.book??null,strength:previous?.strength??null};
   // Start together and paint each answer as it arrives. A slower supplementary
   // basket read must not hold the dated closing-price view behind a spinner.
   await Promise.allSettled([
    ['market','/api/market'],['book','/api/market-book'],['strength','/api/theme-strength?view=current&limit=100']
   ].map(async([key,path])=>{
    const {data}=await api(path);if(loaded.get(el)!==token)return;
    reads[key]=data;marketReads.set(el,reads);
    if(reads.market)renderMarket(el,reads.market,reads.book,reads.strength,s);
   }));
   if(loaded.get(el)===token&&!reads.market)renderMarket(el,null,reads.book,reads.strength,s);
  } else {
   const {data}=await api('/api/site-ideas');if(loaded.get(el)!==token)return;
   renderIdeas(el,data);
  }
 }catch(e){if(loaded.get(el)===token)el.innerHTML=String(html`<h1 class="site-title">${titles[name]}</h1><p class="error">${e.message}</p>`);}
}
export function renderPlan(el,d,s) {
 const steps=arr(d.plan?.plan),cashSteps=steps.filter(p=>isNum(p.cashAfterPct));
 const timeline=steps.length?html`<ol class="tl">${steps.map(p=>html`<li class="${p.state}"><div class="d">${shortDay(p.date)} · ${humanize(p.state)}</div><div class="x">${p.title}${isNum(p.sizePctNav)?` · ${pct(p.sizePctNav)} of your portfolio`:''}</div><div class="c">${p.condition}</div>${p.symbol?html`<a href="/co/${encodeURIComponent(p.symbol)}">Company →</a>`:''}</li>`)}</ol>`:empty('No dated steps in your plan.');
 const cash=cashSteps.length?html`<div class="rows">${cashSteps.map(p=>html`<div class="row"><div>${p.title}<span class="num" style="float:right">${pct(p.cashAfterPct)}</span></div><div class="dist"><i style="width:${p.cashAfterPct}%;background:var(--accent)"></i></div></div>`)}</div>`:'';
 const standing=arr(d.standingPlans);
 el.innerHTML=String(html`<h1 class="site-title">Plan</h1><div class="two"><div>${section('The next steps',timeline)}${cash?section('Cash after each step',cash):''}${section('Standing plans',standing.length?html`${standing.map(p=>html`<div class="card"><div class="name">${p.name}</div>${p.status==='paused'?html`<p class="sub mt12">Paused since ${shortDay(p.pausedSince)}.</p>`:html`<div class="facts mt12">${fact('This week',pct(p.amountPct),'of your portfolio')}${fact('Purchase record',p.purchaseState==='bought'?'Bought':p.purchaseState==='part'?'Part bought':p.purchaseState==='none_complete'?'Not bought':'Unconfirmed',p.coveredThrough?`Evidence through ${shortDay(p.coveredThrough)}`:'')}</div><p class="sub mt12">The confirmed weekly rule continues. An incomplete purchase record does not mean nothing was bought.</p>`}</div>`)}`:empty('No standing plan is configured.'))}</div><div>${section('Watches',watchesView(s?.watches))}${arr(d.events?.events).length?section('Event watches',html`${d.events.events.map(e=>row(e.note,shortDay(e.until),'Watching through this date'))}`):''}${section('Calendar',html`${calendarView(s?.calendar,undefined,s?.clock?.timeZone)}<p class="sub mt12">${s?.clock?.timeZone?.split('/').at(-1)?.replaceAll('_',' ') ?? 'Local'} time. Public schedule checked ${shortDay(d.calendarEvidence?.checkedAt)}. Company dates marked estimated are provider estimates; issuer timing is retained as printed.</p>`,'next 30 days')}</div></div>`);
}
function switchView(rows) {
 return html`${rows.map(r=>html`<div class="row"><div class="name"><span class="dot ${r.state==='red'?'bad':r.state==='watch'?'warn':'ok'}"></span> ${r.rule}</div><div class="sub">${r.reading} · red line: ${r.redLine}</div></div>`)}`;
}
export function renderMarket(el,d,b,strength,s) {
 const market=d?.market, sectors=arr(d?.sectors?.themes),chapters=arr(b?.chapters).filter(c=>c.now);
 const house=b?.unavailable?{now:b.reason??'The current desk view is unavailable.'}:chapters.find(c=>/market/i.test(c.path)),watch=b?.unavailable?undefined:chapters.find(c=>/watch/i.test(c.path)),people=chapters.find(c=>/people/i.test(c.path)),washout=b?.washout;
 const breadth=arr(market?.breadth?.history).map(r=>({date:r.asOf,pct:r.pctAbove50d}));
 const houseBody=house?html`${para(shortProse(house.now))}<a class="more" href="/book">Read the house view →</a>`:empty('No saved house view.');
 const calendar=arr(d?.macro?.releaseCalendar?.events).slice(0,3);
 const themeStamp=`Close ${shortDay(d?.sectors?.asOf)} · median stock returns`;
 el.innerHTML=String(html`<div class="market-page"><h1 class="site-title">Market</h1><div class="market-overnight dim" data-market-overnight hidden></div><div class="market-layout"><div class="market-stocks">${tapeGroups('stocks',market,d?.macro,s?.clock)}${giantsTable(market,s?.holdings,s?.clock)}</div><div class="market-cross">${tapeGroups('cross',market,d?.macro,s?.clock)}${ratesTable(d?.macro)}</div><div class="market-surface"><div class="market-switch-slot"></div>${breadthStrip(market?.breadth)}${datedSection('Themes',themeStamp,html`${themesTable(sectors)}<a class="more market-all-link" href="#market-all-themes" data-all-themes>All ${sectors.length} themes ↓</a><p class="market-foot">Ranks a week ago use today's members. Price rotation, not measured fund flows.</p>`)}</div><aside class="market-context"><div class="market-wide-context">${datedSection('The house view',`Desk view ${shortDay(house?.updated)}`,html`${para(shortProse(house?.now,1))}<a class="more" href="/book">Read the house view →</a>`)}${datedSection('What could break it',`Desk view ${shortDay(watch?.updated)}`,para(shortProse(watch?.now,2)))}${datedSection('Next economic dates',`Checked ${shortDay(d?.macro?.releaseCalendar?.observedAt)}`,calendar.length?html`${calendar.map(c=>row(c.release??c.name,shortDay(c.date)))}`:empty('No confirmed dates in the saved calendar.'))}<div class="market-policy-slot"></div></div><div class="market-leadership-block">${leadershipTable(market)}</div></aside></div><div class="market-lower"><div class="market-house-lower">${datedSection('The house view',`Desk view ${shortDay(house?.updated)}`,houseBody)}<div class="market-temperature-slot"></div></div>${arr(s?.switches?.switch).length?datedSection('The market switch',`Agreed ${shortDay(s?.at)}`,switchView(s.switches.switch)):''}${watch?datedSection('Who moves the market and what could break it',`Desk view ${shortDay(watch.updated)}`,para(watch.now)):''}${datedSection('The crowd',`Saved ${shortDay(s?.at)}`,html`${xView(s?.xItems)}${people?html`<details><summary class="more">Account records and the desk’s read</summary>${para(people.now)}</details>`:''}`)}${datedSection('Washout radar',`Screen ${shortDay(washout?.asOf)}`,washout&&!washout.unavailable?html`<p class="market-foot">${washout.rows.length} names${washout.change?` · ${washout.change.added.length} added, ${washout.change.removed.length} removed`:''}</p><details><summary class="more">Read the saved list</summary>${washout.rows.map(r=>html`<a class="row r-watch" href="/co/${encodeURIComponent(r.symbol)}"><div>${r.company}<small class="dim"> ${r.symbol}</small></div><span class="num">${fmtSignedPct(r.distanceHighPct)} from high</span></a>`)}</details>`:empty(washout?.reason??'No saved washout list yet.'))}<section id="market-all-themes" class="market-full-themes">${datedSection('All themes',themeStamp,html`<details data-full-themes><summary class="more">Open the full table and rank trails</summary><div data-themes-full>${themesTable(sectors,{full:true})}</div></details>`)}</section>${strength?.available&&strength.asOfDate?datedSection('Theme price evidence',`Close ${shortDay(strength.asOfDate)} · ${strength.total} baskets`,html`<details><summary class="more">Show basket coverage</summary>${arr(strength.rows).map(r=>row(r.label??r.name??r.key,`${r.memberCount??r.totalMembers??r.coverage?.ranked??'—'} members`))}</details>`):''}${datedSection('Breadth history',`Closes through ${shortDay(market?.lastSession)} · desk stock universe`,html`<div class="chart" data-breadth></div><p class="market-foot">The desk’s themed universe, not the whole exchange. Coverage may change between dates.</p>`,'data-breadth-history')}</div></div>`);
 bindMarketTables(el);
 el.querySelector('[data-all-themes]')?.addEventListener('click',e=>{e.preventDefault();el.querySelector('[data-full-themes]').open=true;el.querySelector('#market-all-themes').scrollIntoView({behavior:'smooth'});});
 const full=el.querySelector('[data-full-themes]');
 full?.addEventListener('toggle',async()=>{if(!full.open||full.dataset.loaded)return;full.dataset.loaded='1';try{const r=await fetch('/api/market-themes',{cache:'no-store'});if(!r.ok)throw Error();const payload=await r.json();if(full.isConnected)full.querySelector('[data-themes-full]').innerHTML=String(themesTable(payload.data.themes,{full:true}));}catch{delete full.dataset.loaded;if(full.isConnected)full.querySelector('[data-themes-full]').insertAdjacentHTML('beforeend','<p class="market-foot">Rank trails unavailable. Close and reopen the table to retry.</p>');}});
 if(breadth.length)scrubChart(el.querySelector('[data-breadth]'),{rows:breadth,series:[{key:'pct',label:'Above 50-day average',color:'var(--accent)'}],format:pct,label:'Stocks above the 50-day average over saved sessions'});
}

export function renderIdeas(el,d) {
 const stats=d.scoreboard?.summary?.all?.now;
 const decisions=arr(d.decided);
 el.innerHTML=String(html`<h1 class="site-title">Ideas</h1><div class="two"><div>${section('Odds you weighed',arr(d.cards?.cards).length?html`${d.cards.cards.map(betCardView)}`:empty('No saved odds cards yet.'),"from option prices")}</div><div>${section('The desk record',stats?html`<div class="facts">${fact('Against the benchmark',fmtPp(stats.avgVsBenchPct))}${fact('Graded calls',String(stats.n))}</div><p class="sub mt12">Hypothetical calls, not account returns. These are the graded calls with matching price history; unfinished and ungraded calls are separate.</p>`:empty('No completed comparable record in this view.'))}${section('Recently decided',decisions.length?html`${decisions.slice(0,12).map(d=>html`<details class="card"><summary><b>${d.title}</b> <span class="sub">${shortDay(d.updated)}</span></summary><div class="prose mt12">${md(proseWithoutFences(d.body))}</div></details>`)}`:empty('No recorded decisions yet.'))}</div></div>`);
}
export async function renderSheet(path,show,s,api) {
 const title=path==='/book'?'The Book':path==='/watching'?'Watching for you':'The desk';
 const frame=body=>html`<div class="grab"><h3>${title}</h3><button class="close" data-close aria-label="Close">×</button></div>${body}${path==='/watching'?'':html`<button class="btn mt12" data-ask data-ask-title="${title}">${path==='/book'?'Ask the desk':'Ask about the desk'}</button>`}`;
 show(frame(empty('Reading saved evidence…')),title);
 try {
  if(path==='/watching') {
   if(s?.watching)show(frame(watchingView(s.watching)),title);
   const {data}=await api('/api/first').catch(e=>{if(s?.watching)return {data:s};throw e;});
   show(frame(watchingView(data?.watching)),title);
  }else if(path==='/book') {
   const {data}=await api('/api/book');
   const chapters=arr(data.chapters);
   // The weekly page is live (rebuilt each Sunday), so it keeps its own section and date;
   // only the chapters frozen at the archive date sit under the archive notice's heading.
   const weekly=arr(data.first),archived=chapters.map((c,i)=>[c,i]).filter(([c])=>c.archived);
   const whole=c=>chapters.findIndex(x=>x.path===c.path&&!x.archived);
   const notice=data.archivedOn?html`<div class="card"><p>Archive: the Book stopped being updated on ${shortDay(data.archivedOn)}. The desk's current view is on Today, Plan and the company pages.</p></div>`:'';
   show(frame(html`${notice}${weekly.length?weekly.map(c=>html`<div class="sec-keep-meta">${section(c.title,html`${para(c.now)}${whole(c)>=0?html`<button class="more" data-chapter="${whole(c)}">Read the whole weekly page</button>`:''}`,'Weekly page',shortDay(c.updated))}</div>`):section('Weekly page',empty('No weekly page saved yet.'))}${archived.length?section('Archived chapters',html`<div class="rows">${archived.map(([c,i])=>html`<button class="row r-watch" data-chapter="${i}"><span>${c.title??'Chapter unavailable'}</span><span class="sub">${shortDay(c.updated)}</span></button>`)}</div>`):''}<div data-chapter-body></div>`),title);
   const panel=document.querySelector('#panel');
   panel.querySelectorAll('[data-chapter]').forEach(button=>button.addEventListener('click',async()=>{
    const chapter=chapters[+button.dataset.chapter];if(!chapter||chapter.unavailable)return;
    const target=panel.querySelector('[data-chapter-body]');target.textContent='Reading chapter…';
    try {const {data:full}=await api(`/api/book?chapter=${encodeURIComponent(chapter.path)}`);if(!target.isConnected)return;target.innerHTML=String(full.unavailable?empty(full.error??'Chapter unavailable.'):section(full.title,html`${full.archiveNotice?html`<p class="sub">${full.archiveNotice}</p>`:''}<div class="prose">${md(proseWithoutFences(full.body??full.now))}</div>`,full.archived?'Archived Book':'Weekly page',shortDay(full.updated)));target.scrollIntoView({block:'start',behavior:'smooth'});}catch(e){if(target.isConnected)target.textContent=e.message;}
   }));
  }else {
   const picked=new URLSearchParams(location.search).get('note');
   const {data:d}=await api('/api/desk'+(picked?'?note='+encodeURIComponent(picked):'')),status=d.status,budget=status?.budget;
   show(frame(html`${d.selectedNote?section(d.selectedNote.headline??d.selectedNote.title,html`${para(d.selectedNote.body)}<button class="btn small mt12" data-ask-note="${d.selectedNote.file}" data-ask-title="${d.selectedNote.title}">Ask about this note</button>`,'',shortDay(d.selectedNote.createdAt)):''}${section('Sources and freshness',html`${row('Account',shortDay(status?.account?.asOf),status?.account?.source??'No saved account reading')}${row('Daily market prices',shortDay(status?.barsThrough),'Saved complete sessions; no provider refresh')}${row('Economic calendar',shortDay(d.calendarEvidence?.checkedAt),`Public schedule through ${shortDay(d.calendarEvidence?.through)}`)}${row('Watcher prices','Snapshot',status?.watcherPrices??'Last saved observations only')}`)}${budget?section('Data budget',html`<div class="facts">${fact('Credits in 24 hours',String(budget.usedLast24h))}${fact('Desk allowance',String(budget.budget))}${fact('Provider remaining',isNum(budget.providerRemaining)?String(budget.providerRemaining):'—',shortDay(budget.providerAsOf))}${fact('In flight',String(budget.inFlight))}</div>`):''}${section('Recorded jobs',arr(d.jobs?.runs).length?html`<div class="plain-wrap"><table class="plain"><thead><tr><th>Job</th><th>Started</th><th>Result</th><th>Engine / model</th></tr></thead><tbody>${d.jobs.runs.map(j=>html`<tr><td>${humanize(j.job)}</td><td>${shortDay(j.start)}</td><td>${humanize(j.outcome)}</td><td>${[j.engine,j.model].filter(Boolean).join(' / ')||'Not recorded'}</td></tr>`)}</tbody></table></div><p class="sub mt12">Recorded outcomes do not prove a process is running now.</p>`:empty('No recorded jobs.'))}${section('Desk notes',html`${arr(d.notes).map(n=>html`<details class="card"><summary>${n.headline??n.title}<span class="sub"> · ${shortDay(n.createdAt)}</span></summary><div class="sub mt8">${[n.job,n.model,n.persona].filter(Boolean).join(' · ')}</div><div class="prose mt12">${md(n.body)}</div><button class="btn small mt12" data-ask-note="${n.file}" data-ask-title="${n.title}">Ask about this note</button></details>`)}`)}`),title);
  }
 }catch(e){show(frame(html`<p class="error">${e.message}</p>`),title);}
}
