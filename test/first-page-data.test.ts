import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('full fictional demo loads first-page records, options calendar, exact goal FX and optional readings',async()=>{
 const home=mkdtempSync(join(tmpdir(),'first-page-data-'));
 try{
  const child=Bun.spawn([process.execPath,'test/fixtures/first-page-data-probe.ts',join(home,'data')],{cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:home},stdout:'pipe',stderr:'pipe'});
  const [code,out,error]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  expect(error).toBe('');expect(code).toBe(0);
  const result=JSON.parse(out);expect(result).toMatchObject({askValidation:{questionMovedToNeedsYou:true,planQuestionMoved:true,otherPageRejected:true,plainPageAccepted:true},orders:[{quantity:12,state:'to-do'}],waiting:0,lines:2,holdings:6,calendarOptions:1,view:true,score:'number',progress:62,reading:28,legacyProgress:62,missingProgress:null,malformedReading:null,missingReading:null});
  expect(result.crossCurrencyProgress).toBeCloseTo(68.89,2);
 }finally{rmSync(home,{recursive:true,force:true});}
});
