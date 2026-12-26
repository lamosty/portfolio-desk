import { rmSync } from 'node:fs';
process.env.DESK_DEMO='1';
let external=0;
const original=fetch;
globalThis.fetch=(async(input,init)=>{const url=new URL(input instanceof Request?input.url:String(input));if(url.hostname==='127.0.0.1')return original(input,init);external++;throw Error('External access forbidden');}) as typeof fetch;
const {startWebServer}=await import('../../src/web/server');
const server=await startWebServer({port:0});
try {
 const { writeNote } = await import('../../src/store');
 writeNote({source:'interactive',title:'Morning </script><script>alert(1)</script>',body:'Synthetic markup escape probe.',symbols:[],sources:[]});
 writeNote({source:'background',job:'morning',title:'Tool request: synthetic machinery',body:'Synthetic tool request.',symbols:[],sources:[]});
 const get=(path:string,method='GET')=>fetch(server.url.origin+path,{method});
 const page=await get('/'), text=await page.text();
 const api=await get('/api/now'), payload=await api.json();
 const first=await get('/api/first'), firstPayload=await first.json(), firstWrite=await get('/api/first','POST');
 if(first.status!==200||firstWrite.status!==405||!Array.isArray(firstPayload.data.orders)||!firstPayload.data.bitcoin?.score||!firstPayload.data.errors.every((e:{block?:string;text?:string})=>typeof e.block==='string'&&typeof e.text==='string'))throw Error('First page did not expose its composed read-only contract.');
 const trading=payload.data.tradingRecord;
 if(trading?.sales?.length!==12 || trading.coverage.closingShareSells!==12 || trading.coverage.executions!==13
   || trading.sales[0].name!=='Synthetic AAA Corporation' || trading.saleFollowThrough.current.observed!==12
   || trading.realizedBySymbol.length!==4) throw Error('Cached trading record was not composed from demo statements.');
 const symbol=payload.data.holdings[0]?.symbol??'AAA';
 const company=await get(`/api/company/${symbol}`), co=await company.json();
 const routes=await Promise.all(['/co/'+symbol,'/book','/desk','/manifest.webmanifest','/sw.js','/api/plan','/api/market-book','/api/site-ideas','/api/desk','/api/returns?start=2026-09-30'].map(p=>get(p)));
 const invalid=await get('/api/now?since=nope'), invalidStart=await get('/api/returns?start=2026-02-30'), mutation=await get('/api/now','POST');
 const controller=new AbortController();
 const stream=await fetch(server.url.origin+'/api/prices',{signal:controller.signal});
 const reader=stream.body!.getReader();let streamed='';
 const deadline=setTimeout(()=>controller.abort(),3000);
 try {while(!streamed.includes('data: ')){const chunk=await reader.read();if(chunk.done)break;streamed+=new TextDecoder().decode(chunk.value);}}
 finally {clearTimeout(deadline);await reader.cancel();controller.abort();}
 const priceStreamOK=stream.status===200&&stream.headers.get('content-type')==='text/event-stream'&&streamed.includes('"label":"Synthetic"')&&streamed.includes('"source":')&&streamed.includes('"at":');
 console.log(JSON.stringify({html:page.status===200&&text.includes('site-snapshot')&&text.includes('data-first-page')&&text.includes('\"firstPage\":true')&&!text.includes('<!--NOW-->'),api:priceStreamOK&&api.status===200&&Array.isArray(payload.data.holdings)&&payload.data.performance.basis==='daily_end_of_day_flows'&&payload.data.performance.note.includes('Return with deposits and withdrawals taken out')&&co.data.symbol===symbol,routes:routes.every(r=>r.status===200),readOnly:invalid.status===400&&invalidStart.status===400&&mutation.status===405&&!payload.data.changes.rows.some((r:{headline:string})=>r.headline.includes('Tool request'))&&payload.data.changes.rows.filter((r:{headline:string})=>r.headline.startsWith('Morning')).every((r:{verdict?:string})=>r.verdict===undefined),xss:!text.includes('</script><script>alert(1)</script>')&&text.includes('\\u003c/script\\u003e')&&text.includes('&lt;/script&gt;'),external}));
}finally{await server.stop(true);if(process.env.DESK_DATA_DIR)rmSync(process.env.DESK_DATA_DIR,{recursive:true,force:true});}
