import {rmSync} from 'node:fs';
import {startWebServer} from '../../src/web/server';
process.env.DESK_DEMO='1';process.env.DESK_ENV_FILE='/dev/null';
delete process.env.DESK_SITE_LOGIN;delete process.env.DESK_IBKR_CLIENT_ID;
let external=0;const native=globalThis.fetch;
globalThis.fetch=(async(input,init)=>{
 const url=new URL(input instanceof Request?input.url:String(input));
 if(url.hostname==='127.0.0.1')return native(input,init);
 external++;throw Error('Synthetic route probe forbids external requests');
}) as typeof fetch;
const server=await startWebServer({port:0}),dir=process.env.DESK_DATA_DIR!;
try {
 const methods:Record<string,number>={};
 for(const method of ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']){
  const r=await fetch(`${server.url.origin}/api/market-themes`,{method});methods[method]=r.status;
 }
 console.log(JSON.stringify({methods,external}));
} finally {server.stop(true);rmSync(dir,{recursive:true,force:true});}
