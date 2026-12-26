import {test,expect} from'bun:test';import{join}from'node:path';
import{Client}from'@modelcontextprotocol/sdk/client/index.js';import{StdioClientTransport}from'@modelcontextprotocol/sdk/client/stdio.js';
test('affirmative cached screen, strict ratio source, full page denominators, optional missing calendar; zero calls or source changes',async()=>{
 const p=Bun.spawn([process.execPath,'test/fixtures/quality-screen-probe.ts','data'],{cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:process.env.TMPDIR!},stdout:'pipe',stderr:'pipe'});const[o,e,c]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(c)throw new Error(e);const r=JSON.parse(o);
 expect(r).toMatchObject({calls:0,unchanged:true,rejected:true,historical:true});expect(r.first.coverage).toMatchObject({requestedUniqueMembers:3,priceCovered:2,sizeProfitEligible:2,priceMatches:2,returned:1});
 expect(r.first.rows[0]).toMatchObject({symbol:'SYNTH',closingHigh:100,marketCap:{value:70e9},priceEarnings:{value:1.75},priceFreeCashFlow:{value:0.55},averageBasicSharesChangePct:{value:-10},revenueGrowthPct:{value:20},operatingMarginTrendPp:{value:-3.33},washoutWithRevenueGrowth:{value:true}});
 expect(r.next.rows[0].secCache).toMatchObject({fetchedAt:'2026-10-13T22:00:00Z',stale:false});expect(r.next.rows[0]).toMatchObject({symbol:'TIE',revenueGrowthPct:{value:null},operatingMarginTrendPp:{value:null},washoutWithRevenueGrowth:{value:null}});expect(r.next.coverage.priceMatches).toBe(2);expect(JSON.stringify(r.first.rows)).not.toMatch(/heldWeight|ownerIntent|ownerAgreement|navBase/);
 expect(r.first).not.toHaveProperty('washoutWarning');expect(r.washout).toMatchObject({asOf:'2026-10-13',change:null,rows:[{symbol:'SYNTH',close:70}]});expect(r.washout.rows).toHaveLength(1);expect(r.nextWashout.rows).toEqual(r.washout.rows);expect(r.nextWashout.change).toEqual({previousAt:r.washout.evaluatedAt,added:[],removed:[]});
});
test('actual MCP quality schema carries independent input and rejects mixed universe',async()=>{
 const transport=new StdioClientTransport({command:process.execPath,args:['test/fixtures/quality-screen-probe.ts','mcp'],cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:process.env.TMPDIR!},stderr:'pipe'});const client=new Client({name:'quality-synthetic',version:'1'});await client.connect(transport);
 try{const call=await client.callTool({name:'quality_screen',arguments:{symbols:['SYNTH'],detail:true}});expect(call.isError).toBeFalsy();const value=JSON.parse((call.content as {text:string}[])[0]!.text);expect(value.rows[0].marketCap.value).toBe(70e9);expect(value.secWork.requests).toBe(0);
 const invalid=await client.callTool({name:'quality_screen',arguments:{symbols:['SYNTH'],universe:'themes'}});expect(invalid.isError).toBe(true);
 }finally{await client.close();}
});
