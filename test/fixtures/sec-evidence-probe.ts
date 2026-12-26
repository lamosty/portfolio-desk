import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceBudget, boundedSecText, boundedFileText, parseEvidence, warmQualityEvidence, SEC_EVIDENCE_LIMITS } from "../../src/data/sec-evidence";
import { withCachedData } from '../../src/data/access';
import { secFetch } from "../../src/data/sec";
import { accounting, instance, CIK, ACCESSION } from "./quality-screen-data";
const root = mkdtempSync(join(tmpdir(), 'quality-bound-'));
process.env.DESK_DATA_DIR = join(root, 'data'); process.env.OML_DIR = join(root, 'absent'); process.env.HOME = join(root, 'home'); process.env.TMPDIR = join(root, 'tmp');
mkdirSync(process.env.HOME, { recursive: true }); mkdirSync(process.env.TMPDIR, { recursive: true });
process.env.SEC_USER_AGENT = 'synthetic-test research@example.test';
const mode = process.argv[2], url = 'https://data.sec.gov/submissions/CIK0900000001.json';
let calls = 0, cancelled = 0, redirectMode: unknown;
const agents = new Set<string | null>();
const original = globalThis.fetch;
let budget: EvidenceBudget | undefined;
try {
 if (mode === 'queue' || mode === 'pacing') {
  const pacing = join(process.env.HOME!, ".local", "state", "oml-desk", "http"); mkdirSync(pacing,{recursive:true});
  const lock = join(pacing,'sec.gov.lock');
  if (mode === 'queue') writeFileSync(lock,String(process.pid)); else writeFileSync(join(pacing,'sec.gov.json'),JSON.stringify({next:Date.now()+1000}));
  globalThis.fetch = (async () => { calls++; return new Response('{}'); }) as unknown as typeof fetch;
  const first = mode === 'queue' ? secFetch(url) : undefined;
  const controller = new AbortController(); budget = new EvidenceBudget(Date.now,{signal:controller.signal});
  const pending = boundedSecText(url,CIK,budget).catch(()=>'cancelled');
  await Bun.sleep(20); controller.abort(); const result = await pending;
  const before = calls;
  if(mode === 'queue') { rmSync(lock); await first; } else rmSync(join(pacing,'sec.gov.json'));
  await Bun.sleep(160); console.log(JSON.stringify({result,before,calls,claims:budget.requests,foreignLockPreserved:mode!=='queue'||before===0}));
 } else if (mode === 'body' || mode === 'header' || mode === 'worker') {
  budget=new EvidenceBudget(Date.now,{wallMs:40});
  globalThis.fetch=(async (_: RequestInfo | URL,opts?: RequestInit) => { calls++; redirectMode=opts?.redirect;
   if(mode==='header') return new Promise((_,reject)=>opts?.signal?.addEventListener('abort',()=>{cancelled++;reject(new Error('cancelled'));},{once:true}));
   return new Response(new ReadableStream({ start(c){c.enqueue(new Uint8Array([123]));},cancel(){cancelled++;} }));
  }) as unknown as typeof fetch;
  let result='unexpected'; try { if(mode==='worker') await parseEvidence('{}','json',budget,new URL('./sec-evidence-held-worker.ts',import.meta.url)); else await boundedSecText(url,CIK,budget); } catch {result='cancelled';}
  await Bun.sleep(10); console.log(JSON.stringify({result,calls,cancelled,redirectMode}));
 } else if(mode==='redirect'||mode==='bytes'||mode==='aggregate'||mode==='invalidutf8'||mode==='lastslot') {
  budget=new EvidenceBudget();
  if(mode==='aggregate') budget.bytes=SEC_EVIDENCE_LIMITS.totalBytes-1;
  if(mode==='lastslot') budget.perIssuer.set(CIK,4);
  globalThis.fetch=(async (_: RequestInfo | URL,opts?: RequestInit)=>{calls++;redirectMode=opts?.redirect;
   if(mode==='redirect') return new Response('',{status:302,headers:{location:'https://synthetic.invalid'}});
   if(mode==='lastslot') throw new Error('synthetic');
   const payload=mode==='bytes'?new Uint8Array(SEC_EVIDENCE_LIMITS.documentBytes+1):mode==='invalidutf8'?new Uint8Array([255]):new Uint8Array([123,125]);
   return new Response(new ReadableStream({start(c){c.enqueue(payload);c.close();},cancel(){cancelled++;}}),{headers:{'content-length':'1'}});
  }) as unknown as typeof fetch;
  let rejected=0; for(let i=0;i<(mode==='lastslot'?2:1);i++)try{await boundedSecText(url,CIK,budget);}catch{rejected++;}
  console.log(JSON.stringify({calls,rejected,claims:budget.requests,bytes:budget.bytes,redirectMode}));
 } else if(mode==='cache'||mode==='parse') {
  budget=new EvidenceBudget(); const file=join(root,'too-big.json');writeFileSync(file,Buffer.alloc(SEC_EVIDENCE_LIMITS.documentBytes+1));
  let rejected=false;try{if(mode==='cache')await boundedFileText(file,budget);else await parseEvidence('<!DOCTYPE x>'+instance(),'xml',budget);}catch{rejected=true;}
  console.log(JSON.stringify({rejected,calls}));
 } else if(mode==='cachedonly') {
  globalThis.fetch=(async()=>{calls++;throw new Error('no call');}) as unknown as typeof fetch;
  let rejected=false;try{await withCachedData(()=>warmQualityEvidence(['SYNTH']));}catch{rejected=true;}console.log(JSON.stringify({rejected,calls}));
 } else if(mode==='warm'||mode==='late'||mode==='cachedwarm'||mode==='cli'||mode==='amendment'||mode==='nightly'||mode==='noidentity'||mode==='placeholder') {
  const nightly=mode==='nightly'||mode==='noidentity'||mode==='placeholder';
  if(mode==='placeholder')process.env.SEC_USER_AGENT='oml-desk/0.1 sample-desk@example.com';else if(mode==='noidentity')delete process.env.SEC_USER_AGENT;
  budget=new EvidenceBudget();
  globalThis.fetch=(async (input: RequestInfo | URL,opts?: RequestInit)=>{calls++;agents.add(new Headers(opts?.headers).get('User-Agent'));const u=String(input);
   if(u.endsWith('company_tickers.json'))return Response.json({0:{ticker:'SYNTH',cik_str:Number(CIK),title:'Synthetic'}});
   if(u.includes('/submissions/')&&mode==='amendment')return Response.json({filings:{recent:{form:['10-Q/A','10-Q'],accessionNumber:['0900000001-26-000009',ACCESSION],primaryDocument:['amended.htm','synthetic.htm'],filingDate:['2026-10-01','2026-08-01']}}});
   if(u.includes('/submissions/'))return Response.json({filings:{recent:{form:['10-Q'],accessionNumber:[ACCESSION],primaryDocument:['synthetic.htm'],filingDate:['2026-08-01']},files:[{name:'MUST-NOT-FETCH.json'}]}});
   if(u.includes('companyfacts'))return Response.json(accounting());
   if(u.endsWith('/index.json'))return Response.json({directory:{item:[{name:'synthetic_htm.xml'}]}});
   if(u.endsWith('.xml')){if(mode==='late')budget!.controller.abort();return new Response(instance());}
   return new Response('<html>Synthetic primary filing</html>');
  }) as unknown as typeof fetch;
  if(mode==='cachedwarm') {
   const dir=join(process.env.DESK_DATA_DIR!,'cache','sec');mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'company_tickers.json'),JSON.stringify({at:Date.now(),text:JSON.stringify({0:{ticker:'SYNTH',cik_str:Number(CIK)}})}));
  }
  if(nightly) {
   const dir=join(process.env.DESK_DATA_DIR!,'cache','whole-field','accounts');mkdirSync(dir,{recursive:true});
   writeFileSync(join(dir,'index.json'),JSON.stringify({companies:[{ticker:'SYNTH',cik:CIK}]}));
   writeFileSync(join(dir,`${CIK}.json`),JSON.stringify({primary:{form:'10-Q',count:{count:1e9,date:'2026-07-31',filed:'2026-08-01',form:'10-Q'}}}));
   const bars=join(process.env.DESK_DATA_DIR!,'market-history');mkdirSync(bars,{recursive:true});
   const {settledUSSessionDate}=await import('../../src/data/volume');
   writeFileSync(join(bars,'synth.json'),JSON.stringify({series:{TRADES:[{date:settledUSSessionDate(),close:70,provenance:{source:'synthetic',session:'regular',currency:'USD',adjustment:'splits'}}]}}));
  }
  const result=mode==='cli'||nightly?await (await import('../../scripts/warm-quality-evidence')).warmQualityCli(nightly?['--large-us','--limit','1']:['SYNTH','--limit','1']):await warmQualityEvidence(['SYNTH','OTHER'],{budget,limit:1});const file=join(process.env.DESK_DATA_DIR!,'cache','quality-evidence','SYNTH.json');
  const shared=join(process.env.DESK_DATA_DIR!,'cache','sec',`companyfacts-${CIK}.json`);
  const sharedFacts=existsSync(shared)?JSON.parse(JSON.parse(readFileSync(shared,'utf8')).text):null;
  // The nightly run gives each failed company a short reason; a direct warm shows the message itself.
  let refusal='';if(mode==='noidentity'||mode==='placeholder')try{await warmQualityEvidence(['SYNTH'],{limit:1});}catch(e){refusal=(e as Error).message;}
  const paused=existsSync(join(process.env.HOME!,'.local','state','oml-desk','http','sec.gov.json'));
  console.log(JSON.stringify({...result,refusal,paused,calls,agents:[...agents],published:existsSync(file),identity:existsSync(file)?JSON.parse(readFileSync(file,'utf8')).symbol:null,sharedFacts:sharedFacts?.entityName??null}));
 }
} finally { budget?.close();globalThis.fetch=original;rmSync(root,{recursive:true,force:true}); }
