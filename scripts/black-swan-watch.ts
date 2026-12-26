#!/usr/bin/env bun
import { politeExitCode } from "../src/data/polite-http";
import { observationReport } from "../src/black-swan/observation";
import { join } from "node:path";
import { config } from "../src/config";
import { saveLevelJson } from "../src/level-watch";
import { readConfig } from "../src/black-swan/config";
import { deliver, loadState, poll, prepare, transports } from "../src/black-swan/watch";

if(import.meta.main){
  const args=process.argv.slice(2),root=join(config().dataDir,"black-swan");
  try{
    prepare(root);
    if(!args.includes("--locked")){
      const p=Bun.spawn(["flock","-n","-E","0",join(root,"watch.lock"),process.execPath,import.meta.path,...args,"--locked"],{stdout:"inherit",stderr:"inherit"});process.exitCode=await p.exited;
    }else{
      const signal=AbortSignal.timeout(110000),c=readConfig(root),dry=args.includes("--dry-run"),now=Date.now(),io=transports(config().buildLead);
      if(args[0]==="report"){const i=args.indexOf("--since");if(i<0||!args[i+1])throw new Error("report requires --since <ISO>");console.log(JSON.stringify(observationReport(root,args[i+1]!),null,2));}
      else if(args[0]==="deliver")console.log(JSON.stringify({delivery:await deliver(root,args[1]??"",c,loadState(root),io,now,signal,dry)}));
      else if(args[0]==="replay"){
        const { replay }=await import("../src/black-swan/replay");
        console.log(JSON.stringify(await replay(root,c,signal,args.slice(1).find(a=>!a.startsWith("--")))));
      }else if(args[0]==="probe-gdelt"){
        const source=c.sources.find(s=>s.id==="gdelt"&&s.kind==="broad-news");
        if(!source)throw new Error("GDELT source is not configured");
        const target=join(root,"gdelt-probe");
        const r=await poll(target,{...c,sources:[{...source,enabled:true}]},now,signal,io,{dry:true,exposure:async()=>({freePct:null,tight:true,source:"unavailable",asOf:null})});
        console.log(JSON.stringify({at:new Date(now).toISOString(),source:"gdelt",status:r.sources.gdelt?.status,articleCount:(r.sources.gdelt?.data as {articleCount?:number}|undefined)?.articleCount??null,newSignals:r.hit?.signals.length??0,errors:r.errors}));
        if(r.errors.length||r.sources.gdelt?.status!=="ok")process.exitCode=1;
      }else{
        // Dry runs use a separate state tree and cannot consume real wakes/caps.
        const target=dry?join(root,"dry-run"):root;prepare(target);
        const r=await poll(target,c,now,signal,io,{dry});
        console.log(JSON.stringify({dry,exposure:r.exposure,sources:Object.fromEntries(Object.entries(r.sources).map(([k,v])=>[k,{status:v.status,detail:v.detail}])),newSignals:r.hit?.signals.length??0}));
      }
    }
  }catch{
    try{saveLevelJson(root,"error.json",{at:new Date().toISOString(),error:"Watcher cannot run; retained state unchanged. No failure message sent."});}catch{}
    console.error("Black-swan watcher cannot run; inspect private state and config.");process.exitCode=politeExitCode();
  }
}
