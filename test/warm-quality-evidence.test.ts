import {test,expect} from 'bun:test';import{join}from'node:path';
async function run(mode:string){const p=Bun.spawn([process.execPath,'test/fixtures/sec-evidence-probe.ts',mode],{cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:process.env.TMPDIR!},stdout:'pipe',stderr:'pipe'});const[o,e,c]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(c)throw new Error(e);return JSON.parse(o);}
test('finite fake SEC warm publishes affirmative primary evidence plus accounting, no archives',async()=>{expect(await run('warm')).toMatchObject({calls:6,requests:6,published:true,identity:'SYNTH',unprocessed:['OTHER'],paidRequests:0,rows:[{symbol:'SYNTH',status:'warmed'}]});});
test('cached mapping saves a network slot, no cache age invention',async()=>{expect(await run('cachedwarm')).toMatchObject({calls:5,requests:5,published:true});});
test('abort at last document leaves no publication and no late success',async()=>{expect(await run('late')).toMatchObject({calls:6,published:false,rows:[{symbol:'SYNTH',status:'unavailable'}]});});
test('actual CLI parser feeds finite fake warm; cached-only bypass never acquires',async()=>{expect(await run('cli')).toMatchObject({calls:6,published:true,paidRequests:0});expect(await run('cachedonly')).toEqual({rejected:true,calls:0});});
test('a newer unsupported amendment is retained in selection and stops old-original publication',async()=>{
 expect(await run('amendment')).toMatchObject({calls:2,requests:2,published:false,rows:[{symbol:'SYNTH',status:'unavailable'}]});
});
test('nightly warm without a usable SEC contact sends nothing, records no pause and publishes nothing',async()=>{
 for(const mode of ['noidentity','placeholder']){
  const result=await run(mode);
  expect(result).toMatchObject({calls:0,requests:0,agents:[],paused:false,published:false,rows:[{symbol:'SYNTH',status:'unavailable'}]});
  expect(result.refusal).toContain('no request was sent, because SEC_USER_AGENT holds no usable contact');
  expect(JSON.stringify(result)).not.toContain('sample-desk@example.com');
 }
});
test('warm reuses the original Companyfacts cache contract for symbol reads',async()=>{
 expect(await run('warm')).toMatchObject({sharedFacts:'Invented Synthetic Issuer',published:true});
});
test('nightly CLI selects a stored large US issuer and publishes both cache contracts',async()=>{
 expect(await run('nightly')).toMatchObject({calls:6,requests:6,published:true,selection:{candidates:['SYNTH']},rows:[{symbol:'SYNTH',status:'warmed'}],sharedFacts:'Invented Synthetic Issuer',paidRequests:0,brokerRequests:0});
});
