import { existsSync } from "node:fs";
import { join } from "node:path";
import { ownedText } from "../idea-journal";
import { saveLevelJson } from "../level-watch";
import { HOUR } from "./model";
import { deliveryDeadline, loadState, validateVerdict, type Hit, type IO, type Verdict } from "./watch";
import { readConfig } from "./config";
import { observe } from "./observation";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import { plusDays, sessionInstant } from "../price-watch-model";

/** Check the entire failure interval, including a session that has now closed. */
function overlapsRegularSession(since:number,now:number){
  const last=sessionClock(new Date(now).toISOString()).date;
  for(let day=sessionClock(new Date(since).toISOString()).date;day<=last;day=plusDays(day,1)){
    const end=usRegularCloseMinute(day);
    if(end!==undefined&&since<sessionInstant(day,end)&&now>=sessionInstant(day,570))return true;
  }
  return false;
}

export async function health(root:string,now:number,io:Pick<IO,"lead">,signal:AbortSignal,dry=false){
  let status:any;try{status=JSON.parse(ownedText(join(root,"status.json")));}catch{}
  let state:Record<string,string>={};if(existsSync(join(root,"health.json")))state=JSON.parse(ownedText(join(root,"health.json")));
  const problems:string[]=[];
  if(!status||!Number.isFinite(Date.parse(status.at))||now-Date.parse(status.at)>30*60000)problems.push("poller: no successful run in the last 30 minutes");
  for(const [name,s] of Object.entries(status?.sources??{}) as [string,any][]){
    if(!Number.isFinite(s.failingSince)||s.failingSince>now)continue;
    const duringSession=overlapsRegularSession(s.failingSince,now),hours=duringSession?1:6;
    if(now-s.failingSince>=hours*HOUR)problems.push(`source ${name}: unavailable for more than ${duringSession?"one hour (failure overlaps US regular trading hours)":"six hours"}`);
  }
  if(existsSync(join(root,"state.json"))){
    const work=loadState(root),c=readConfig(root);
    for(const [id,h] of Object.entries(work.hits)){
      if(h.status==="uncertain")problems.push(`start ${id}: uncertain start; inspect the board before retrying`);
      if(h.delivery==="uncertain")problems.push(`send ${id}: uncertain send; never retry blindly`);
      let v:Verdict|undefined,fresh=false;
      try{
        const hit=JSON.parse(ownedText(join(root,"hits",`${id}.json`))) as Hit;
        v=JSON.parse(ownedText(join(root,"verdicts",`${id}.json`)));
        fresh=validateVerdict(id,h,hit,v!,now)==="valid";
      }catch{}
      if(h.status==="started"&&!fresh&&now-(h.startedAt??h.at)>45*60000)problems.push(`judge ${id}: started more than 45 minutes ago without a verdict`);
      if(fresh&&v!.phone&&["unresolved","price shock","2022 switch","plumbing"].includes(v!.verdict)&&!h.delivery&&now>(h.deliveryDueAt??deliveryDeadline(c,v!,h.at)))problems.push(`delivery ${id}: deliverable verdict missed its delivery window`);
    }
  }
  const active=new Set(problems.map(p=>p.split(":")[0]!));let cleared=false;
  for(const key of Object.keys(state))if(!active.has(key)){delete state[key];cleared=true;}
  if(cleared&&!dry)saveLevelJson(root,"health.json",state);
  const fresh=problems.filter(p=>{const key=p.split(":")[0]!;return !state[key]||state[key]==="failed";});
  for(const problem of problems)observe(root,now,"health",{problem,dry});
  if(fresh.length&&!dry){
    for(const problem of fresh)state[problem.split(":")[0]!]="sending";saveLevelJson(root,"health.json",state);
    let result:string;try{result=await io.lead(`Black-swan health: ${fresh.join("; ")}. Inspect the private watch status. No phone notification has been sent.`,signal);}catch{result="uncertain";}
    for(const problem of fresh)state[problem.split(":")[0]!]=result;saveLevelJson(root,"health.json",state);
  }
  return {at:new Date(now).toISOString(),problems,dry};
}
