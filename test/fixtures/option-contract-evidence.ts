import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {createHash} from "node:crypto";
import type {ResolutionEvidence} from "../../src/calc/option-inputs";

/** Synthetic original broker response shapes; never extra fields on a provider quote. */
export function contractEvidence(optionSymbol:string,observedAt="2026-09-20T15:00:00Z",stockType="COMMON"):ResolutionEvidence {
 const m=optionSymbol.match(/^([A-Z.]+)(\d{6})([CP])(\d{8})$/)!;const symbol=m[1]!,expiry=`20${m[2]}`,strike=Number(m[4])/1000;
 const option:any={contract:{conId:1000+strike,symbol,secType:"OPT",currency:"USD",exchange:"SMART",tradingClass:symbol,localSymbol:optionSymbol,lastTradeDateOrContractMonth:expiry,strike,right:m[3],multiplier:100},underConId:101,underSymbol:symbol,underSecType:"STK",realExpirationDate:expiry};
 return {source:"ibkr_contract_details",observedAt,underlyings:[{contract:{conId:101,symbol,secType:"STK" as any,currency:"USD",primaryExch:stockType==="ETF"?"ARCA":"NASDAQ"},stockType}],option,optionAlternatives:[option],definitions:[{underConId:101,tradingClass:symbol,multiplier:"100",expirations:[expiry]}]};
}
export function indexContractEvidence(dataDir:string,optionSymbols:string[],sourceFile:string) {
 for(const symbol of optionSymbols) {
  const dir=join(dataDir,"cache","ibkr-market","option-resolution",createHash("sha1").update(symbol).digest("hex"));
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,sourceFile.split("/").at(-1)!),"");
 }
}
export function seedContractEvidence(dataDir:string,optionSymbols:string[],stockType="COMMON",indexed=true) {
 const dir=join(dataDir,"cache","ibkr-market");mkdirSync(dir,{recursive:true});
 const rows=optionSymbols.map(optionSymbol=>({optionSymbol,resolution:contractEvidence(optionSymbol,undefined,stockType)}));
 const key=`chain:synthetic-retained-resolution:${optionSymbols.join(",")}`;
 const file=join(dir,createHash("sha1").update(key).digest("hex")+".json");writeFileSync(file,JSON.stringify({at:Date.parse("2026-09-20T15:00:00Z"),value:rows}));
 if(indexed)indexContractEvidence(dataDir,optionSymbols,file);
 return file;
}
