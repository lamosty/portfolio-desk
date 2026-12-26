import { expect, test } from "bun:test";
import { parseInstance } from "../src/data/sec-evidence-worker";
import { reportedEquityEstimate, comparativeAverageShares } from "../src/calc/quality-screen";
import { instance, primary } from "./fixtures/quality-screen-data";
test("complete extracted instance supports a positive single common class value", () => {
  expect(reportedEquityEstimate(primary(), "SYNTH", 70, "2026-10-13").value).toBe(70e9);
  expect(Object.keys(parseInstance(instance()).contexts)).toHaveLength(3);
});
test("ADR, second common context, count conflict and weighted-only reject", () => {
  const adr = primary(instance().replace('Common stock', 'American depositary common shares')); expect(reportedEquityEstimate(adr, "SYNTH", 70, "2026-10-13").value).toBeNull();
  const conflict = primary(instance('<dei:EntityCommonStockSharesOutstanding contextRef="count" unitRef="shares">2</dei:EntityCommonStockSharesOutstanding>')); expect(reportedEquityEstimate(conflict, "SYNTH", 70, "2026-10-13").value).toBeNull();
  const only = primary(); only.document.facts = only.document.facts.filter(f => !f.concept.endsWith('EntityCommonStockSharesOutstanding')); expect(reportedEquityEstimate(only, "SYNTH", 70, "2026-10-13").value).toBeNull();
  const second = primary(); second.document.contexts.count!.dimensions = { 'us-gaap:StatementClassOfStockAxis': 'fixture:UnlistedClass' }; expect(reportedEquityEstimate(second, "SYNTH", 70, "2026-10-13").value).toBeNull();
});
test("DTD, truncation, duplicate context, namespace and unit issues fail closed", () => {
  expect(() => parseInstance('<!DOCTYPE x [<!ENTITY e SYSTEM "https://synthetic.invalid">]>' + instance())).toThrow();
  expect(() => parseInstance(instance().slice(0, -10))).toThrow();
  expect(() => parseInstance(instance().replace('id="prior"', 'id="cover"'))).toThrow();
  const wrong = primary(instance().replaceAll('http://xbrl.sec.gov/dei/2026', 'https://synthetic.invalid/dei')); expect(reportedEquityEstimate(wrong, "SYNTH", 70, "2026-10-13").value).toBeNull();
  const units = primary(); units.document.units.shares = {kind:"product",numerator:[{namespace:"http://www.xbrl.org/2003/iso4217",name:"USD"}],denominator:[]}; expect(reportedEquityEstimate(units, "SYNTH", 70, "2026-10-13").value).toBeNull();
});
test("average share conflicts, unsupported class, split presentation preserve unknown", () => {
  const e = primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">The company effected a stock split.</us-gaap:EarningsPerShareTextBlock>')); expect(comparativeAverageShares(e).value).toBeNull();
  const e2 = primary(); e2.document.facts.push({ ...e2.document.facts.find(f => f.context === 'prior' && f.unit === 'shares')!, value: 10 }); expect(comparativeAverageShares(e2).value).toBeNull();
});
test('registered debt is not a second common class; unlisted second class/context still rejected',()=>{
 const e=primary();e.document.contexts.debt={...e.document.contexts.cover!,id:'debt',dimensions:{'us-gaap:StatementClassOfStockAxis':'fixture:Debt'}};
 e.document.facts.push({concept:'dei:Security12bTitle',context:'debt',value:'Senior notes',nil:false});
 expect(reportedEquityEstimate(e,'SYNTH',70,'2026-10-13').value).toBe(70e9);
 e.document.facts.push({concept:'dei:Security12bTitle',context:'debt',value:'Class B common stock',nil:false});
 expect(reportedEquityEstimate(e,'SYNTH',70,'2026-10-13').value).toBeNull();
});
test('unknown unit namespace/entity scheme, transformed fact, nil count and missing period reject',()=>{
 expect(reportedEquityEstimate(primary(instance().replace('xbrli:shares','dei:shares')),'SYNTH',70,'2026-10-13').value).toBeNull();
 expect(()=>parseInstance(instance().replaceAll('scheme="http://www.sec.gov/CIK"','scheme="https://synthetic.invalid"'))).toThrow();
 expect(()=>parseInstance(instance().replace('unitRef="shares" decimals="0"','unitRef="shares" scale="6" decimals="0"'))).toThrow();
 const e=primary();e.document.facts.push({concept:'dei:EntityCommonStockSharesOutstanding',context:'count',unit:'shares',nil:true,value:''});expect(reportedEquityEstimate(e,'SYNTH',70,'2026-10-13').value).toBeNull();
 const d=primary();d.document.facts=d.document.facts.filter(f=>f.concept!=='dei:DocumentPeriodEndDate');expect(reportedEquityEstimate(d,'SYNTH',70,'2026-10-13').value).toBeNull();
});
test('warrant/rights title mentioning common stock never maps as requested common shares',()=>{
 const wrong=primary(instance().replace('Common stock','Common stock purchase warrants'));expect(reportedEquityEstimate(wrong,'SYNTH',70,'2026-10-13').value).toBeNull();
 const e=primary();e.document.contexts.warrant={...e.document.contexts.cover!,id:'warrant',dimensions:{'us-gaap:StatementClassOfStockAxis':'fixture:Warrant'}};
 e.document.facts.push({concept:'dei:Security12bTitle',context:'warrant',value:'Warrants to purchase common stock',nil:false});expect(reportedEquityEstimate(e,'SYNTH',70,'2026-10-13').value).toBe(70e9);
});
test('CDATA split disclosures remain primary data and normalize intervening count units',()=>{
 const e=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover"><![CDATA[On September 1, 2026, the company effected a stock split at a ratio of 2-for-1.]]></us-gaap:EarningsPerShareTextBlock>'),'2026-10-01');
 expect(reportedEquityEstimate(e,'SYNTH',35,'2026-10-13').value).toBe(70e9);
});
test('other-party or unclassified split narratives cannot invent issuer normalization',()=>{
 const e=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On September 1, 2026, a customer effected a stock split at a ratio of 2-for-1.</us-gaap:EarningsPerShareTextBlock>'),'2026-10-01');
 expect(reportedEquityEstimate(e,'SYNTH',35,'2026-10-13').value).toBeNull();
});
test('regular USD/share EPS coexists with a single-share count; unit products/divisions never count',()=>{
 const normal=primary();expect(normal.document.units.normalEPS).toMatchObject({kind:'divide',numerator:[{namespace:'http://www.xbrl.org/2003/iso4217',name:'USD'}],denominator:[{namespace:'http://www.xbrl.org/2003/instance',name:'shares'}]});
 expect(reportedEquityEstimate(normal,'SYNTH',70,'2026-10-13').value).toBe(70e9);
 const product=primary(instance().replace('<xbrli:measure>xbrli:shares</xbrli:measure>','<xbrli:measure>xbrli:shares</xbrli:measure><xbrli:measure>xbrli:shares</xbrli:measure>'));
 expect(product.document.units.shares!.numerator).toHaveLength(2);expect(reportedEquityEstimate(product,'SYNTH',70,'2026-10-13').value).toBeNull();
 const divided=primary(instance().replace('contextRef="count" unitRef="shares"','contextRef="count" unitRef="normalEPS"'));expect(reportedEquityEstimate(divided,'SYNTH',70,'2026-10-13').value).toBeNull();
 const alias=primary(instance().replace('<xbrli:measure>xbrli:shares</xbrli:measure>','<xbrli:measure xmlns:local="http://www.xbrl.org/2003/instance">local:shares</xbrli:measure>'));expect(reportedEquityEstimate(alias,'SYNTH',70,'2026-10-13').value).toBe(70e9);
});
test('same-context distinct common class titles contradict affirmative mapping; repeated same title is harmless',()=>{
 const contradictory=primary(instance('<dei:Security12bTitle contextRef="cover">Class B common stock</dei:Security12bTitle>'));expect(reportedEquityEstimate(contradictory,'SYNTH',70,'2026-10-13').value).toBeNull();
 const repeated=primary(instance('<dei:Security12bTitle contextRef="cover">Common Stock</dei:Security12bTitle>'));expect(reportedEquityEstimate(repeated,'SYNTH',70,'2026-10-13').value).toBe(70e9);
});
test('EPS restatement basis cannot be certified by unrelated prose or a different EPS period',()=>{
 const missing='The company effected a stock split. The comparative share basis is not established.';
 const unrelated=primary(instance(`<us-gaap:EarningsPerShareTextBlock contextRef="cover">${missing}</us-gaap:EarningsPerShareTextBlock><dei:EntityRegistrantName contextRef="cover">The company has retrospectively revised its shares.</dei:EntityRegistrantName>`));expect(comparativeAverageShares(unrelated).value).toBeNull();
 const otherPeriod=primary(instance(`<us-gaap:EarningsPerShareTextBlock contextRef="cover">${missing}</us-gaap:EarningsPerShareTextBlock><us-gaap:EarningsPerShareTextBlock contextRef="prior">The company's shares and earnings per share have been retrospectively revised.</us-gaap:EarningsPerShareTextBlock>`));expect(comparativeAverageShares(otherPeriod).value).toBeNull();
 const supported=primary(instance(`<us-gaap:EarningsPerShareTextBlock contextRef="cover">The company's shares and earnings per share have been retrospectively revised for the split.</us-gaap:EarningsPerShareTextBlock>`));expect(comparativeAverageShares(supported).value).toBeCloseTo(-10);
});
test('completed event/file/collection/count/price chronology cannot fabricate a confirmed split',()=>{
 const xml=instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On September 1, 2026, the company effected a stock split at a ratio of 2-for-1.</us-gaap:EarningsPerShareTextBlock>');
 expect(reportedEquityEstimate(primary(xml),'SYNTH',35,'2026-10-13').value).toBeNull();
 expect(reportedEquityEstimate(primary(xml),'SYNTH',35,'2026-08-15').value).toBeNull();
 const valid=primary(xml,'2026-10-01');expect(reportedEquityEstimate(valid,'SYNTH',35,'2026-10-13').value).toBe(70e9);
 valid.fetchedAt='2026-08-01T22:00:00Z';expect(reportedEquityEstimate(valid,'SYNTH',35,'2026-10-13').value).toBeNull();
 expect(reportedEquityEstimate(primary(),'SYNTH',70,'2026-07-01').value).toBeNull();
});
test('EPS comparative revision cannot redeem a completed split asserted before its filing',()=>{
 const e=primary(instance('<us-gaap:EarningsPerShareTextBlock contextRef="cover">On September 1, 2026, the company effected a stock split at a ratio of 2-for-1. The company\'s shares and earnings per share have been retrospectively revised.</us-gaap:EarningsPerShareTextBlock>'));
 expect(comparativeAverageShares(e).value).toBeNull();
});
