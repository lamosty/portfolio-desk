/** Resolve local midnight as a wall-clock date, including 23/25-hour days. */
export function changeWindow(mode,lastVisit,now=Date.now(),timeZone) {
 if(mode==='visit')return Number.isFinite(Date.parse(lastVisit??''))?lastVisit:new Date(now-864e5).toISOString();
 const date=new Intl.DateTimeFormat('sv-SE',{timeZone}).format(now);
 const day=new Date(Date.parse(`${date}T12:00:00Z`)-(mode==='yesterday'?864e5:0)).toISOString().slice(0,10);
 let at=Date.parse(`${day}T12:00:00Z`);
 for(let i=0;i<3;i++) {
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at).map(p=>[p.type,p.value]));
  at+=(Date.parse(day)-Date.parse(`${p.year}-${p.month}-${p.day}`))+(-Number(p.hour)*60-Number(p.minute))*60000;
 }
 return new Date(at).toISOString();
}
