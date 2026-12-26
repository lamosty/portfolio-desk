import {expect,test} from 'bun:test';

test('mounted first-page holdings and tape dim retained Live IBKR and Coinbase observations after 90 seconds',async()=>{
 // Keep browser globals, Date.now and the async chart import out of Bun's shared
 // test-module graph; the child awaits chart loading and disposes its mount.
 const child=Bun.spawn([process.execPath,'run','test/fixtures/first-price-age-probe.ts'],{stdout:'pipe',stderr:'pipe'});
 const [out,error,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 expect(error).toBe('');expect(code).toBe(0);
 expect(JSON.parse(out)).toEqual({checked:2,chartReady:true});
});
