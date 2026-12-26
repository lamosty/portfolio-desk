/** Public tape identities. A proxy contributes returns, never a headline market level. */
const real = (label, realSymbol, fundSymbol, unit='points', decimals=0, currency='USD', futuresSymbol) => ({label,kind:'real',realSymbol,fundSymbol,unit,decimals,currency,futuresSymbol,description:`${label}: ${realSymbol}${fundSymbol ? `; saved ${fundSymbol} fund closes for 20 days and shape` : ''}.`});
const fund = (label,symbol) => ({label,kind:'fund',fundSymbol:symbol,unit:'fund',decimals:2,currency:'USD',description:`${label}: the change in the ${symbol} fund. The fund's price is not a market level.`});
export const TAPE_GROUPS = [
 {id:'us',column:'stocks',label:'US stocks',rows:[real('S&P 500','^GSPC','SPY','points',0,'USD','ES=F'),real('Nasdaq 100','^NDX','QQQ','points',0,'USD','NQ=F'),real('Russell 2000','^RUT','IWM','points',0,'USD','RTY=F'),real('S&P equal weight','^SPXEW','RSP'),real('Dow','^DJI','DIA','points',0,'USD','YM=F')]},
 {id:'sectors',column:'stocks',label:'Sectors · funds, change only',rows:[real('Semis','^SOX','SMH'),fund('Tech','XLK'),fund('Financials','XLF'),fund('Energy','XLE'),fund('Discretionary','XLY'),fund('Staples','XLP')]},
 {id:'abroad',column:'stocks',label:'Abroad',rows:[real('Europe','^STOXX50E',undefined,'points',0,'EUR'),real('Japan','^N225',undefined,'points',0,'JPY'),real('Korea','^KS11','EWY','points',0,'KRW'),real('Hong Kong','^HSI','FXI','points',0,'HKD')]},
 {id:'fear',column:'cross',label:'Rates and fear',rows:[real('10-year yield','^TNX',undefined,'yield',2),real('VIX','^VIX',undefined,'vix',1),fund('Long bonds','TLT'),fund('Junk bonds','HYG')]},
 {id:'commodities',column:'cross',label:'Commodities',rows:[{...real('Oil, US','CL=F','USO','usd',2),description:'US West Texas Intermediate crude futures, dollars per barrel; USO fund closes for 20 days and shape.'},{...real('Oil, Brent','BZ=F',undefined,'usd',2),description:'Brent crude futures, dollars per barrel.'},{...real('Natural gas','NG=F','UNG','usd',2),description:'Natural gas futures, dollars per million BTU; UNG fund closes for 20 days and shape.'},real('Gold','GC=F','GLD','usd',0),real('Silver','SI=F','SLV','usd',2),{...real('Copper','HG=F',undefined,'usd',2),description:'COMEX copper futures, dollars per pound, not cents per pound.'}]},
 {id:'currencies',column:'cross',label:'Currencies',rows:[real('Euro in dollars','EURUSD=X',undefined,'fx',4),real('Dollar in yen','JPY=X',undefined,'fx',4,'JPY'),real('Dollar index','DX-Y.NYB',undefined,'points',2)]},
 {id:'crypto',column:'cross',label:'Crypto',rows:[{...real('Bitcoin','BTC-USD',undefined,'usd',0),crypto:true},{...real('Ether','ETH-USD',undefined,'usd',0),crypto:true}]}
];
export const TAPE_ROWS = TAPE_GROUPS.flatMap(g=>g.rows);
export const GIANTS = [['AAPL','Apple'],['MSFT','Microsoft'],['NVDA','Nvidia'],['AMZN','Amazon'],['META','Meta'],['GOOGL','Alphabet'],['TSLA','Tesla'],['AVGO','Broadcom']];
export function formatLevel(value, row) {
 if(row.kind==='fund') return 'fund';
 if(!Number.isFinite(value)) return '—';
 const n=value.toLocaleString('en-US',{minimumFractionDigits:row.decimals,maximumFractionDigits:row.decimals});
 return row.unit==='yield'?`${n}%`:row.unit==='usd'?`$${n}`:n;
}
export function usualMove(closes) {
 const xs=closes.slice(-30), changes=[];
 for(let i=1;i<xs.length;i++){const a=typeof xs[i-1]==='number'?xs[i-1]:xs[i-1]?.close,b=typeof xs[i]==='number'?xs[i]:xs[i]?.close;if(a>0&&b>0)changes.push(Math.abs((b/a-1)*100));}
 if(changes.length<29)return null;
 changes.sort((a,b)=>a-b);const i=Math.floor(changes.length/2);return changes.length%2?changes[i]:(changes[i-1]+changes[i])/2;
}
export function bigMoveMultiple(change, closes) { const base=usualMove(closes);return Number.isFinite(change)&&base>0&&Math.abs(change)>base*2.5?Math.abs(change)/base:null; }
/** One observation-age decision for rows, banners and the first page: Live
 * 90 seconds, Delayed 30 minutes, capped at 20 minutes for futures. A live
 * connection is not evidence that its retained last trade is still current. */
export function quoteAge(quote, now=Date.now()) {
 // The demo's clock stands still, so its made-up prices never age.
 if(quote?.label==='Synthetic')return {current:true,label:'Synthetic',ageMs:0,maxAgeMs:Infinity};
 const labelLimit=quote?.label==='Live'?90_000:30*60_000;
 const maxAgeMs=Math.min(labelLimit,quote?.symbol?.endsWith('=F')?20*60_000:Infinity);
 const ageMs=Number(now)-Date.parse(quote?.at);
 const current=['Live','Delayed'].includes(quote?.label)&&Number.isFinite(ageMs)&&ageMs>=-5000&&ageMs<=maxAgeMs;
 return {current,label:current?quote.label:'Snapshot',ageMs:Number.isFinite(ageMs)?ageMs:null,maxAgeMs};
}
/** The server supplies calendar-checked absolute instants. Recompute against
 * now on every paint: a snapshot's phase is never a lasting session fact. */
export function tapeSession(clock={}, now=new Date()) {
 const at=Number(now),parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now),p=Object.fromEntries(parts.map(p=>[p.type,p.value]));
 const minute=Number(p.hour)*60+Number(p.minute),weekend=p.weekday==='Sat'||p.weekday==='Sun'&&minute<1080||p.weekday==='Fri'&&minute>=1020;
 const open=Date.parse(clock.sessionOpen),close=Date.parse(clock.sessionClose),next=Date.parse(clock.nextOpen);
 const dateAt=v=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York'}).format(new Date(v));
 const sameDate=Number.isFinite(open)&&dateAt(open)===dateAt(at);
 let phase='unknown';
 if(Number.isFinite(open)&&Number.isFinite(close)&&close>open&&sameDate) {
  phase=at<open?'premarket':at<close?'regular':at<close+4*3600_000?'after_hours':'closed';
 } else if(Number.isFinite(next)&&at<next) phase='closed';
 const regular=phase==='regular',known=phase!=='unknown';
 return {phase,regular,weekend,overnight:known&&!weekend&&!regular,header:regular||phase==='after_hours'?'Today':'Since close'};
}

export function leadershipRatios(rows) {
 const by=new Map(rows.map(r=>[r.symbol,r]));
 return [['RSP','SPY','Equal weight / S&P 500','more stocks joining in'],['IWM','SPY','Small caps / S&P 500','small companies leading'],['SMH','SPY','Semis / S&P 500','chips leading'],['QQQ','SPY','Nasdaq 100 / S&P 500','big tech leading'],['HYG','TLT','Junk / long Treasuries','bond buyers taking risk'],['XLY','XLP','Discretionary / staples','shoppers spending'],['GLD','SPY','Gold / S&P 500','money hiding in gold']].map(([a,b,label,meaning])=>{
  const x=by.get(a),y=by.get(b),aligned=!!x?.asOf&&x.asOf===y?.asOf;
  const change=k=>aligned&&Number.isFinite(x[k])&&Number.isFinite(y[k])?( (1+x[k]/100)/(1+y[k]/100)-1)*100:null;
  const yd=new Map((y?.closes30??[]).map(p=>[p.date,p.close]));
  return {label,meaning,aligned,asOf:aligned?x.asOf:null,chg5d:change('chg5d'),chg20d:change('chg20d'),closes30:aligned?(x.closes30??[]).filter(p=>yd.get(p.date)>0).map(p=>({date:p.date,close:p.close/yd.get(p.date)})):[]};
 });
}
