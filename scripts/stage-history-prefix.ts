import { resolve, dirname, isAbsolute } from "node:path";
import { readPrefixInput, stageHistoryPrefix, type PrefixManifest } from "../src/data/stage-history-prefix";

// Manual explicit inputs only; no live-store discovery, fallback, scheduler or promotion.
export async function main(args=process.argv.slice(2)){
  const startedAt=performance.now();
  if(args.length!==4 || args[0]!=="--manifest" || args[2]!=="--stage-root" || !isAbsolute(args[1]!) || !isAbsolute(args[3]!))
    throw new Error("Use --manifest ABSOLUTE_FILE --stage-root ABSOLUTE_PRIVATE_DIRECTORY; stage only.");
  const file=args[1]!,raw=JSON.parse(readPrefixInput(file,1024*1024));
  if(!Array.isArray(raw.items) || raw.items.length!==2)throw new Error("Phase A manifest unavailable.");
  const manifest:PrefixManifest={...raw,items:raw.items.map((item:any)=>{
    if(typeof item.retainedFile!=="string")throw new Error("Explicit retained snapshot required.");
    const retainedFile=isAbsolute(item.retainedFile)?item.retainedFile:resolve(dirname(file),item.retainedFile);
    return {...item,retainedBytes:readPrefixInput(retainedFile)};
  })};
  const controller=new AbortController(),stop=()=>controller.abort();
  process.on("SIGINT",stop);process.on("SIGTERM",stop);
  try{const result=await stageHistoryPrefix(manifest,args[3]!,controller.signal,{startedAt});console.log(JSON.stringify(result));return result.status==="staged"?0:1;}
  finally{process.off("SIGINT",stop);process.off("SIGTERM",stop);}
}
if(import.meta.main){try{process.exitCode=await main();}catch{console.error("History prefix staging unavailable; no promotion performed.");process.exitCode=1;}}
