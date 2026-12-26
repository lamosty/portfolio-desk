#!/usr/bin/env bun
import { politeExitCode } from "../src/data/polite-http";
import { join } from "node:path";
import { config } from "../src/config";
import { prepare, transports } from "../src/black-swan/watch";
import { health } from "../src/black-swan/health";
import { readConfig } from "../src/black-swan/config";
if(import.meta.main){
  try{const root=join(config().dataDir,"black-swan");prepare(root);const args=process.argv.slice(2);
    if(!args.includes("--locked")){const p=Bun.spawn(["flock","-n","-E","0",join(root,"health.lock"),process.execPath,import.meta.path,...args,"--locked"],{stdout:"inherit",stderr:"inherit"});process.exitCode=await p.exited;}
    else { readConfig(root); console.log(JSON.stringify(await health(root,Date.now(),transports(config().buildLead),AbortSignal.timeout(30000),args.includes("--dry-run")))); }
  }catch{console.error("Black-swan health check cannot run; no failure push sent.");process.exitCode=politeExitCode();}
}
