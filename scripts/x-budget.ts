import { config } from "../src/config";
import { guardXSpend, setXBudget, X_BUDGET_SET } from "../src/data/x-budget";

if(import.meta.main){
  try{
    const args=process.argv.slice(2),mode=args.shift(),root=config().dataDir;
    if(mode==="set"){
      const flags=new Map<string,string>();
      for(let i=0;i<args.length;i+=2){const key=args[i]!;if(key==="--lead-link")throw Error("X budget lead now lives in desk.config.json lead; remove --lead-link.");if(!["--spent","--balance","--cap","--auto-recharge","--as-of"].includes(key)||!args[i+1]||flags.has(key))throw Error();flags.set(key,args[i+1]!)}
      if(!["--spent","--balance","--cap","--auto-recharge","--as-of"].every(key=>flags.has(key))||!["on","off"].includes(flags.get("--auto-recharge")!))throw Error();
      const cash=(key:string)=>{const text=flags.get(key)!;if(!/^\d+(?:\.\d{1,4})?$/.test(text))throw Error();return Number(text)};
      await setXBudget(root,{capUsd:cash("--cap"),consoleSpendUsd:cash("--spent"),prepaidBalanceUsd:cash("--balance"),autoRecharge:flags.get("--auto-recharge")==="on",asOf:flags.get("--as-of")!});
    }else if(mode!=="status"||args.length)throw Error();
    const result=await guardXSpend({dataDir:root,kind:"feed",maximumSpendUsd:0});
    console.log(JSON.stringify({...result.budget,status:result.reason,...(!result.allowed?{message:result.message}:{})},null,2));
  }catch{console.error(`X budget unavailable. Use ${X_BUDGET_SET}, or bun scripts/x-budget.ts status.`);process.exitCode=1}
}
