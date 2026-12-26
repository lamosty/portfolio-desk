import { expect, test } from "bun:test";
import { optionInputs, selectedContract, fieldObservation, type SelectedOption } from "../src/calc/option-inputs";
import { bsPrice, evaluate, conservativeEvaluation } from "../src/calc/options";
import type { OptionRow } from "../src/data/marketdata";
import {contractEvidence} from "./fixtures/option-contract-evidence";
// Authored fictional broker identities, dates and contract numbers.
import authoredIdentity from "./fixtures/authored-contract-identity.json";
import type { ResolutionEvidence } from "../src/calc/option-inputs";
const now=Date.parse("2026-09-30T15:00:00Z"), at=new Date(now).toISOString();
function selected(strike=100, overrides:Partial<SelectedOption["quote"]>={}):SelectedOption {
 const row:OptionRow={optionSymbol:`AAA261030C${String(strike*1000).padStart(8,"0")}`,expiration:"2026-10-30",strike,side:"call",dte:999,underlyingPrice:999,iv:4,delta:.99,multiplier:100,multiplierSource:"standard_contract_filter"};
 row.resolution=contractEvidence(row.optionSymbol);
 return {row,action:"buy",quote:{optionSymbol:row.optionSymbol,source:"marketdata",bid:3,ask:5,iv:.3,underlyingPrice:100,updated:at,contractBasis:selectedContract(row,"AAA",now),...overrides}};
}
test("supported selected provider snapshot and broker field receipts are affirmative",()=>{
 const s=selected();const input=optionInputs([s],"AAA",now,.04);expect(input.ok).toBe(true);if(!input.ok)throw Error('fixture');
 expect(input.S).toBe(100);expect(input.legs[0]!.price).toBe(4);expect(input.legs[0]!.iv).toBe(.3);expect(input.dte).toBeCloseTo(30+5/24);
 const q=selected(100,{source:"ibkr",marketDataType:1,fieldSources:{bid:"ibkr",ask:"ibkr",underlyingPrice:"ibkr_model",iv:"ibkr_model"},fieldTimes:{bid:at,ask:at,underlyingPrice:at,iv:at}});
 expect(optionInputs([q],"AAA",now,.04).ok).toBe(true);q.quote.marketDataType=3;expect(optionInputs([q],"AAA",now,.04).ok).toBe(false);
});
test("final inclusive300s observations, stale/future/mixed fields and uncrossed sides",()=>{
 for(const age of [300000,300001,-1]){const s=selected(100,{updated:new Date(now-age).toISOString()});expect(optionInputs([s],"AAA",now,.04).ok).toBe(age===300000);}
 for(const quote of [{bid:6},{ask:undefined},{underlyingPrice:undefined},{fieldSources:{bid:"ibkr",ask:"marketdata"}}, {fieldTimes:{underlyingPrice:new Date(now-900000).toISOString()}}])expect(optionInputs([selected(100,quote)],"AAA",now,.04).ok).toBe(false);
 expect(fieldObservation(selected().quote,"bid",now).timeBasis).toBe("provider_snapshot");
});
test("missing/stale selected IV infers only accepted mid/common spot; no stale discovery inputs",()=>{
 for(const q of [{iv:undefined},{fieldTimes:{iv:new Date(now-900000).toISOString()}},{fieldTimes:{iv:new Date(now-1000).toISOString()}}]){
  const s=selected(100,q),result=optionInputs([s],"AAA",now,.04);expect(result.ok).toBe(true);if(!result.ok)throw Error('fixture');
  expect(result.legs[0]!.iv).not.toBe(s.row.iv);expect(result.ivEvidence[0]).toMatchObject({basis:"European_model_inversion"});expect(bsPrice(result.S,100,result.T,.04,result.legs[0]!.iv,"call")).toBeCloseTo(4,8);
 }
 expect(optionInputs([selected(100,{iv:undefined,underlyingPrice:200})],"AAA",now,.04).ok).toBe(false);
});
test("common newest spread spot, no equal-time conflicts; absent/stale other spot may use common candidate",()=>{
 const a=selected(100,{updated:new Date(now-1000).toISOString(),underlyingPrice:99}),b=selected(110);b.action='sell';
 const input=optionInputs([a,b],"AAA",now,.04);expect(input.ok).toBe(true);if(!input.ok)throw Error('fixture');
 expect(input.S).toBe(100);expect(input.commonSpot.asynchronous).toBe(true);expect(input.ivEvidence[0]).toMatchObject({basis:"European_model_inversion"});
 a.quote.updated=at;expect(optionInputs([a,b],"AAA",now,.04).ok).toBe(false);
 for(const quote of [{underlyingPrice:undefined},{fieldTimes:{underlyingPrice:new Date(now-900000).toISOString()}}])expect(optionInputs([selected(100,quote),b],"AAA",now,.04).ok).toBe(true);
 const bad=selected();bad.quote.contractBasis={...bad.quote.contractBasis!,currency:'EUR'};expect(optionInputs([bad,b],"AAA",now,.04).ok).toBe(false);
});
test('common underlying identity must agree across independently admitted legs; option IDs may differ',()=>{
 const a=selected(100),b=selected(110);b.action='sell';
 expect(a.row.resolution!.option.contract.conId).not.toBe(b.row.resolution!.option.contract.conId);
 expect(optionInputs([a,b],'AAA',now,.04).ok).toBe(true);
 for(const mismatch of ['conId','stockType','primaryExch']){
  const other=selected(110),e=other.row.resolution!;other.action='sell';
  if(mismatch==='conId'){e.underlyings[0]!.contract.conId=777;e.option.underConId=777;e.definitions[0]!.underConId=777;}
  if(mismatch==='stockType')e.underlyings[0]!.stockType='ETF';
  if(mismatch==='primaryExch')e.underlyings[0]!.contract.primaryExch='ARCA';
  other.quote.contractBasis=selectedContract(other.row,'AAA',now);
  expect(other.quote.contractBasis).toBeDefined();
  const r=optionInputs([a,other],'AAA',now,.04);expect(r.ok).toBe(false);if(r.ok)throw Error('fixture');
  expect(r.reason).toBe('common_resolved_underlying_identity_conflict');
 }
 b.row.resolution!.observedAt='2026-09-21T15:00:00Z';
 a.quote.updated=new Date(now-1000).toISOString();a.quote.underlyingPrice=99;
 const asynchronous=optionInputs([a,b],'AAA',now,.04);expect(asynchronous.ok).toBe(true);if(!asynchronous.ok)throw Error('fixture');expect(asynchronous.S).toBe(100);
 a.quote.underlyingPrice=undefined;expect(optionInputs([a,b],'AAA',now,.04).ok).toBe(true);
});
test("one final clock rechecks first leg, session close and positive subday expiry",()=>{
 const a=selected(),b=selected(110);expect(optionInputs([a,b],"AAA",now+300001,.04).ok).toBe(false);
 const sameDay=selected();sameDay.row={...sameDay.row,optionSymbol:'AAA260930C00100000',expiration:'2026-09-30',resolution:contractEvidence('AAA260930C00100000')};sameDay.quote={...sameDay.quote,optionSymbol:sameDay.row.optionSymbol,contractBasis:selectedContract(sameDay.row,'AAA',now)};
 const result=optionInputs([sameDay],'AAA',now,.04);expect(result.ok).toBe(true);if(!result.ok)throw Error('fixture');expect(result.dte).toBeCloseTo(5/24,14);
 const exact=Date.parse('2026-09-30T20:00:00Z');sameDay.quote.updated=new Date(exact).toISOString();expect(optionInputs([sameDay],'AAA',exact,.04).ok).toBe(false);
 expect(optionInputs([selected(100,{updated:'2026-09-30T20:00:00.001Z'})],'AAA',exact+1,.04).ok).toBe(false);
 sameDay.row.expiration='2026-09-31';expect(optionInputs([sameDay],'AAA',now,.04).ok).toBe(false);
});
test("explicit subday T reaches mid/conservative probability/annualization; defaults unchanged",()=>{
 const s=selected(),r=optionInputs([s],'AAA',now,.04);if(!r.ok)throw Error('fixture');const legs=r.legs.map(l=>({...l,action:'sell' as const}));
 const T=(5/24)/365;const normal=evaluate('short_put',100,5/24,.04,legs), explicit=evaluate('short_put',100,5/24,.04,legs,T);
 expect(normal.expectedMove1SdPct).toBe(1.6);expect(normal.annualizedPct).toBe(1460);expect(explicit.expectedMove1SdPct).toBeLessThan(normal.expectedMove1SdPct);expect(explicit.annualizedPct!).toBeGreaterThan(normal.annualizedPct!);
 expect(conservativeEvaluation('short_put',100,5/24,.04,legs,now,T).evaluation).toEqual(evaluate('short_put',100,5/24,.04,legs.map(l=>({...l,price:l.bid!})),T));
 for(const value of [0,-1,NaN,Infinity]){expect(()=>evaluate('short_put',100,1,.04,legs,value)).toThrow();expect(()=>conservativeEvaluation('short_put',100,1,.04,legs,now,value)).toThrow();}
});
test('half-day expiry is the supported actual regular close, not16:00 or clamped next day',()=>{
 const clock=Date.parse('2026-11-27T17:59:59Z'),s=selected();s.row={...s.row,optionSymbol:'AAA261127C00100000',expiration:'2026-11-27',resolution:contractEvidence('AAA261127C00100000')};s.quote={...s.quote,optionSymbol:s.row.optionSymbol,updated:new Date(clock).toISOString(),contractBasis:selectedContract(s.row,'AAA',clock)};
 const r=optionInputs([s],'AAA',clock,.04);expect(r.ok).toBe(true);if(!r.ok)throw Error('fixture');expect(r.expiresAt).toBe('2026-11-27T18:00:00.000Z');expect(r.T).toBe(1000/(365*864e5));
 s.quote.updated='2026-11-27T18:00:00Z';expect(optionInputs([s],'AAA',clock+1000,.04).ok).toBe(false);
});
test('finite native premium bounds reject impossible calls/puts even with supplied IV; valid IV need not fit model price',()=>{
 for(const quote of [{bid:149,ask:151},{bid:1e308,ask:1e308}])expect(optionInputs([selected(100,quote)],'AAA',now,.04).ok).toBe(false);
 const put=selected(100,{bid:149,ask:151});put.row={...put.row,side:'put',optionSymbol:'AAA261030P00100000',resolution:contractEvidence('AAA261030P00100000')};put.quote={...put.quote,optionSymbol:put.row.optionSymbol,contractBasis:selectedContract(put.row,'AAA',now)};expect(optionInputs([put],'AAA',now,.04).ok).toBe(false);
 put.quote.bid=3;put.quote.ask=5;expect(optionInputs([put],'AAA',now,.04).ok).toBe(true);
 const supplied=optionInputs([selected(100,{bid:30,ask:32,iv:.3})],'AAA',now,.04);expect(supplied.ok).toBe(true);if(!supplied.ok)throw Error('fixture');expect(supplied.legs[0]!.iv).toBe(.3);expect(supplied.legs[0]!.price).toBe(31);
});
test('affirmative resolved stock/ETF responses required; multiplier/unknown or contradictory identities never imply settlement',()=>{
 const mutations=[(s:SelectedOption)=>{delete s.row.resolution;},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.secType='IND' as any;},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.symbol='BBB';},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.currency='EUR';},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.primaryExch='SMART';},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.conId=undefined;},(s:SelectedOption)=>{s.row.resolution!.observedAt=new Date(now+1).toISOString();},(s:SelectedOption)=>{s.row.resolution!.option.underConId=999;},(s:SelectedOption)=>{s.row.resolution!.definitions[0]!.underConId=999;},(s:SelectedOption)=>{s.row.resolution!.underlyings.push({...s.row.resolution!.underlyings[0]!,contract:{...s.row.resolution!.underlyings[0]!.contract,conId:999}});},(s:SelectedOption)=>{s.row.resolution!.optionAlternatives.push({...s.row.resolution!.option,contract:{...s.row.resolution!.option.contract,currency:'EUR'}});},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.stockType='PREFERRED';}];
 for(const mutate of mutations){const s=selected();mutate(s);expect(optionInputs([s],'AAA',now,.04).ok).toBe(false);}
 const etf=selected();etf.row.resolution=contractEvidence(etf.row.optionSymbol,undefined,'ETF');etf.quote.contractBasis=selectedContract(etf.row,'AAA',now);expect(optionInputs([etf],'AAA',now,.04).ok).toBe(true);
});
test('verified US ADRs retain depositary-share units through selected quote admission',()=>{
 const adr=selected();adr.row.resolution=contractEvidence(adr.row.optionSymbol,undefined,'ADR');
 adr.row.resolution.underlyings[0]!.contract.primaryExch='NYSE';
 adr.quote.contractBasis=selectedContract(adr.row,'AAA',now);
 expect(adr.quote.contractBasis?.underlyingUnit).toBe('american_depositary_share');
 expect(optionInputs([adr],'AAA',now,.04).ok).toBe(true);
 adr.quote.contractBasis={...adr.quote.contractBasis!,underlyingUnit:'common_share'};
 expect(optionInputs([adr],'AAA',now,.04).ok).toBe(false);
 for(const mutate of [(s:SelectedOption)=>{s.row.resolution!.option.underConId=999;},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.currency='EUR';},(s:SelectedOption)=>{s.row.resolution!.underlyings[0]!.contract.primaryExch='LSE';},(s:SelectedOption)=>{s.row.multiplier=10;},(s:SelectedOption)=>{s.row.resolution!.option.contract.localSymbol='BBB261030C00100000';}]){
  const bad=structuredClone(adr);mutate(bad);expect(selectedContract(bad.row,'AAA',now)).toBeUndefined();
 }
});

test("authored fictional ZZQX timed expiry passes; mismatches and malformed suffixes still refuse", () => {
 const optionSymbol=authoredIdentity.option.contract.localSymbol.replaceAll(" ", "");
 const row:OptionRow={optionSymbol,expiration:"2026-10-09",strike:authoredIdentity.option.contract.strike,side:"call",dte:4,underlyingPrice:100,multiplier:100,multiplierSource:"standard_contract_filter",resolution:structuredClone(authoredIdentity) as unknown as ResolutionEvidence};
 const clock=Date.parse("2026-10-05T15:00:00Z");
 expect(row.resolution!.option.contract.lastTradeDateOrContractMonth).toBe("20261009 16:00:00 US/Eastern");
 expect(selectedContract(row,"ZZQX",clock)).toBeDefined();
 for(const value of ["20261009", "20261009 16:00:00 US/Eastern", "20261008 16:00:00 US/Eastern", "20261008", "20261009 junk", "20261009 16:00 US/Eastern", "20261009 25:00:00 US/Eastern", "20261009 16:60:00 US/Eastern", "20261009 16:00:00", "20261009  16:00:00 US/Eastern", "20261009 16:00:00 US/Eastern extra", "20261009 16:00:00 US/Eastern\n"]) {
  const r=structuredClone(row);
  r.resolution!.option.contract.lastTradeDateOrContractMonth=value;
  for(const d of r.resolution!.optionAlternatives)d.contract.lastTradeDateOrContractMonth=value;
  expect(!!selectedContract(r,"ZZQX",clock)).toBe(["20261009", "20261009 16:00:00 US/Eastern"].includes(value));
 }
 const conflict=structuredClone(row);conflict.resolution!.option.realExpirationDate="20261008";
 for(const d of conflict.resolution!.optionAlternatives)d.realExpirationDate="20261008";
 expect(selectedContract(conflict,"ZZQX",clock)).toBeUndefined();
});
test("outside the session, saved last-session quotes are valued at that close and labelled",()=>{
 const regular=optionInputs([selected()],"AAA",now,.04);expect(regular.ok).toBe(true);expect("basis" in regular).toBe(false);expect(regular.evaluatedAt).toBe(at);
 const close=Date.parse("2026-10-02T20:00:00Z"),saturday=Date.parse("2026-10-03T15:00:00Z"),s=selected(100,{updated:new Date(close-120000).toISOString()});
 const r=optionInputs([s],"AAA",saturday,.04);if(!r.ok||!("basis" in r))throw Error("fixture");
 expect(r).toMatchObject({basis:"last-close",asOf:"2026-10-02",label:"as of the 2026-10-02 close; not a live price; not for entering orders now",evaluatedAt:"2026-10-02T20:00:00.000Z"});
 expect(r.T).toBe((Date.parse(r.expiresAt)-close)/(365*864e5));expect(r.legs[0]!.price).toBe(4);
 for(const updated of ["2026-10-02T19:00:00Z","2026-10-01T19:59:00Z","2026-10-02T20:00:01Z"]){
  const missing=optionInputs([selected(100,{updated})],"AAA",saturday,.04);expect(missing.ok).toBe(false);if(missing.ok)throw Error("fixture");expect(missing.reason).toBe("no_saved_quotes_from_last_session");
 }
 const crossed=optionInputs([selected(100,{updated:new Date(close-1000).toISOString(),bid:6})],"AAA",saturday,.04);if(crossed.ok)throw Error("fixture");expect(crossed.reason).toBe("fresh_uncrossed_selected_sides_required");
});
