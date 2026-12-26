import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir,'sources'); process.env.MARKETDATA_API_TOKEN = 'synthetic';
const NativeDate = Date, now = () => NativeDate.parse(JSON.parse(readFileSync(join(dir,'control.json'),'utf8')).now);
globalThis.Date = new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now()]),get:(t,k)=>k==='now'?now:Reflect.get(t,k)});
mock.module('../../src/data/ibkr',()=>({liveSnapshot:async()=>({account:'SYNTHETIC',fetchedAt:new Date().toISOString(),accounts:1,baseCurrency:'USD',netLiquidation:1000,totalCash:1000,fx:{USD:1},positions:[],fills:[]})}));
const market = { ...await import('../../src/data/ibkr-market') };
mock.module('../../src/data/ibkr-market',()=>({...market,cachedIBKRQuote:(symbol:string)=>{
 const c=JSON.parse(readFileSync(join(dir,'control.json'),'utf8'));
 return c.quote && symbol==='AAA' ? {symbol,source:'ibkr',last:100,bid:99,ask:101,updated:new Date(now()-60000).toISOString(),lastTradeAt:new Date(now()-60000).toISOString()} : undefined;
}}));
seedContractEvidence(process.env.DESK_DATA_DIR!,['AAA260925C00100000']);
globalThis.fetch = (async(input:string|URL|Request)=>{
 const u = new URL(String(input)), stamp = Date.parse('2026-09-25T12:00:00Z')/1000;
 const underlying=JSON.parse(readFileSync(join(dir,'control.json'),'utf8')).underlying??100;
 const bid=underlying>105?20.9:1.9,ask=underlying>105?21.1:2;
 if(u.hostname.includes('sec.gov')) return Response.json({});
 if(u.pathname.includes('earnings')) return Response.json({s:'no_data'});
 if(u.pathname.includes('chain')) return Response.json({s:'ok',optionSymbol:['AAA260925C00100000'],expiration:[stamp],dte:[4],side:['call'],strike:[100],iv:[0.3],delta:[0.5],underlyingPrice:[underlying],bid:[bid],ask:[ask],updated:[now()/1000]});
 if(u.pathname.includes('quotes')) return Response.json({s:'ok',bid:[bid],ask:[ask],iv:[0.3],underlyingPrice:[underlying],updated:[now()/1000]});
 throw Error('Synthetic gate test forbids provider requests');
}) as typeof fetch;
await import('../../src/server');
