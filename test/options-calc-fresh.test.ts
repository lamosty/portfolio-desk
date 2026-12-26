import { expect,test } from "bun:test";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
async function probe(mode:string){const root=mkdtempSync(join(tmpdir(),'desk-option-fresh-'));try{
 const p=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures/options-calc-fresh-probe.ts'),root,mode],{cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:join(root,'home')},stdout:'pipe',stderr:'pipe'});
 const deadline=mode.startsWith('cache-special-')?setTimeout(()=>p.kill('SIGKILL'),2000):undefined;
 try{const [out,err,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(exit)throw Error(err||'Synthetic cache probe exceeded its deadline');return JSON.parse(out);}finally{if(deadline)clearTimeout(deadline);}
}finally{rmSync(root,{recursive:true,force:true});}}
function noValuation(r:any){expect(r.status).toBe('unavailable');for(const k of ['capital','maxLoss','probProfitPct','totals','conservative','forLogIdea'])expect(r[k]).toBeUndefined();}
test('fresh selected underlying sets covered-call capital; discovery/mid receipt never replace fields',async()=>{
 const {result:r,paths}=await probe('positive');expect(r.status).toBe('current');expect(r.underlying).toBe(105);expect(r.capital).toBe(10500);expect(r.breakeven).toBe(102);expect(r.legs[0].price).toBe(3);
 expect(r.totals.capitalPctNav).toBe(105);expect(r.inputs.commonSpot.timeBasis).toBe('provider_snapshot');expect(r.forLogIdea.legs[0].price).toBe(3);
 expect(paths.filter((p:string)=>p.includes('/quotes/'))).toHaveLength(1);expect(paths.filter((p:string)=>p.includes('/chain/'))).toHaveLength(1);expect(paths.find((p:string)=>p.includes('/chain/'))).toContain('mode=cached');
 expect(paths.every((p:string)=>/\/options\/(quotes|chain)\/|\/stocks\/earnings\//.test(p))).toBe(true);
});
test('fresh selected quote IV inference ignores stale rowIV, using actual accepted sides, not q.mid',async()=>{
 const {result:r}=await probe('infer');expect(r.status).toBe('current');expect(r.inputs.ivEvidence[0].basis).toBe('European_model_inversion');expect(r.inputs.legs[0].iv).not.toBe(4);expect(r.inputs.legs[0].price).toBe(3);
});
for(const mode of ['missing-spot','wrong-contract','crossed','stale','stale-leg','advance','enrichment','session','expiry','equal-conflict','broker-delayed','mixed-stale','delayed','budget','timeout','invalid-iv','impossible-call','overflow-mid','missing-admission','ambiguous-admission','wrong-scope-admission','conflicting-cache','oversized-admission','fx-overflow','tiny-nav','totals-overflow','leg-rounding-overflow'])test(`fresh whole structure fails closed: ${mode}`,async()=>{
 const r=await probe(mode);noValuation(r.result);const selected=r.paths.filter((p:string)=>p.includes('/options/quotes/'));expect(selected.length).toBeLessThanOrEqual(['stale-leg','advance','expiry','session','equal-conflict','budget','leg-rounding-overflow'].includes(mode)?2:1);
 expect(new Set(selected).size).toBe(selected.length);if(mode==='delayed')expect(selected).toHaveLength(0);if(mode==='timeout')expect(r.ledger.some((x:any)=>x.status===0&&x.consumed===null)).toBe(true);if(mode==='budget')expect(selected).toHaveLength(1);
});
test('direct contract count rejects before acquisition, literal1/100 preserve normal totals',async()=>{
 for(const mode of ['count-0','count-101','count-fraction','count-string','count-infinite','count-null']){const r=await probe(mode);expect(r.error).toContain('integer from 1 to 100');expect(r.paths).toEqual([]);expect(r.brokerAttempts).toBe(0);}
 for(const n of [1,100]){const r=await probe(`count-${n}`);expect(r.result.status).toBe('current');expect(r.result.contracts).toBe(n);expect(r.result.totals.capital).toBe(10500*n);expect(r.result.totals.capitalPctNav).toBe(105*n);expect(r.result.conservative.totals.capital).toBe(10500*n);expect(r.result.conservative.totals.maxLossPctNav).toBe(103*n);}
});
test('qualified retained ETF resolution admits actual fresh provider fields without a new lookup',async()=>{const r=await probe('etf');expect(r.result.status).toBe('current');expect(r.result.selection.rows[0].optionSymbol).toBe('AAA261030C00110000');expect(r.result.inputs.observations[0].quote.contractBasis.source).toBe('ibkr_resolved_stock_option');expect(r.paths.filter((s:string)=>s.includes('/quotes/'))).toHaveLength(1);});
test('details-only evidence survives missing broker quote permission and a later disconnect', async () => {
 const r = await probe('details-only');
 expect(r.result.status).toBe('current');
 expect(r.second.status).toBe('current');
 expect(r.held.option.contract.strike).toBe(110);
 expect(r.second.inputs.observations[0].quote).toMatchObject({ source: 'marketdata', fallbackReason: 'IBKR connection unavailable' });
 expect(r.initialRequests).toBe(2); // One chain attempt and one details-only qualification.
 expect(r.qualificationRequests).toBe(r.initialRequests);
 expect(r.paths.filter((p: string) => p.includes('/options/quotes/'))).toHaveLength(2);
});
test('failed security definitions identify the step and contract without buying a provider quote', async () => {
 const r = await probe('details-step');
 noValuation(r.result);
 expect(r.result.detail).toContain('AAA261030C00110000');
 expect(r.result.detail).toContain('security-definition');
 expect(r.paths.filter((p: string) => p.includes('/options/quotes/'))).toHaveLength(0);
});
test('whole spread refuses different resolved underlying IDs before capital or priced log',async()=>{
 const r=await probe('cross-leg-identity');noValuation(r.result);expect(r.result.reason).toBe('common_resolved_underlying_identity_conflict');
 expect(r.paths.filter((p:string)=>p.includes('/options/quotes/'))).toHaveLength(2);
});
for(const kind of ['fifo','symlink','directory','hardlink'])test(`special admission cache entry is refused without waiting or acquisition: ${kind}`,async()=>{
 const r=await probe(`cache-special-${kind}`);noValuation(r.result);expect(r.brokerAttempts).toBe(0);
 expect(r.paths.filter((p:string)=>p.includes('/options/quotes/'))).toHaveLength(0);
});
test('resolved original responses publish only after guarded success; late ownership/option failure never publishes admission',async()=>{
 const r=await probe('resolution-producer');expect(r.result.value).toHaveLength(2);expect(r.retained).toMatchObject({source:'ibkr_contract_details',underlyings:[{contract:{secType:'STK',currency:'USD',primaryExch:'NASDAQ',conId:101}}]});expect(r.references).toHaveLength(2);expect(r.active).toBe(0);expect(r.listeners).toBe(0);expect(r.paths).toEqual([]);
 for(const mode of ['resolution-late-failure','resolution-permission-failure']){const r=await probe(mode);expect(r.result.value).toBeUndefined();expect(r.retained).toBeUndefined();expect(r.references).toEqual([]);expect(r.active).toBe(0);expect(r.listeners).toBe(0);expect(r.paths).toEqual([]);}
 const exact=await probe('resolution-exact');expect(exact.result.value).toHaveLength(1);expect(exact.retained.option.contract.strike).toBe(110);expect(exact.references).toHaveLength(1);expect(exact.active).toBe(0);expect(exact.listeners).toBe(0);expect(exact.paths).toEqual([]);
},30000);
test('one common freshest spread spot; missing other underlying can use it without extra calls',async()=>{
 for(const mode of ['spread-newest','missing-one']){const {result:r,paths}=await probe(mode);expect(r.status).toBe('current');expect(r.inputs.S).toBe(mode==='spread-newest'?106:105);expect(r.inputs.ivEvidence[0].basis).toBe(mode==='spread-newest'?'European_model_inversion':'selected_quote');expect(paths.filter((p:string)=>p.includes('/quotes/'))).toHaveLength(2);}
});
test('live broker fields accepted without paid selected quote; delayed broker never upgraded',async()=>{
 const r=await probe('broker');expect(r.result.status).toBe('current');expect(r.result.inputs.commonSpot.timeBasis).toBe('local_receipt');expect(r.paths.filter((p:string)=>p.includes('/quotes/'))).toHaveLength(0);expect(r.brokerAttempts).toBe(1);
});
test('stored fresh live quote reused; fresh disk timestamp cannot revive stale snapshot',async()=>{
 const fresh=await probe('cache');expect(fresh.second.status).toBe('current');expect(fresh.paths.filter((p:string)=>p.includes('/quotes/'))).toHaveLength(1);
 const stale=await probe('stale-cache');expect(stale.result.underlying).toBe(105);expect(stale.paths.filter((p:string)=>p.includes('/quotes/'))).toHaveLength(1);
 const cached=await probe('cached-only');expect(cached.result.status).toBe('current');expect(cached.paidDelta).toBe(0);expect(cached.brokerAcquisitionDelta).toBe(0);
});
test('actual selected broker adapter replaces stale fields, reuses valid cache and drains subscriptions',async()=>{
 const r=await probe('adapter');expect(r.first.underlyingPrice).toBe(105);expect(r.second).toEqual(r.first);expect(r.cachedOnly).toEqual(r.first);expect(r.requestsAfterReuse).toBe(1);expect(r.requestsAfterCachedOnly).toBe(1);expect(r.staleCachedOnly.underlyingPrice).toBeUndefined();expect(r.third.underlyingPrice).toBe(105);expect(r.brokerAttempts).toBe(2);expect(r.active).toBe(0);expect(r.cancelled).toBe(2);expect(r.listeners).toBe(0);expect(r.paths).toEqual([]);
});
test('weekend valuation uses Friday-close saved quotes, labelled and stale for logging',async()=>{
 const {result:r}=await probe('last-close');expect(r.status).toBe('last_close');expect(r.basis).toBe('last-close');expect(r.asOf).toBe('2026-10-02');
 expect(r.label).toBe('as of the 2026-10-02 close; not a live price; not for entering orders now');expect(r.inputs.evaluatedAt).toBe('2026-10-02T20:00:00.000Z');
 expect(r.capital).toBe(10500);expect(r.forLogIdea.priceQuality).toBe('stale');expect(r.forLogIdea.legs.every((l:any)=>l.priceQuality==='stale')).toBe(true);
 expect(r.conservative.executable).toBe(false);
});
