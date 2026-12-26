import { appendFileSync, constants, closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
export type Observation={at:string;event:string;[key:string]:unknown};
// Append only, private, and durable before an external effect. No account amounts.
export function observe(root:string,now:number,event:string,data:Record<string,unknown>={}){
  const fd=openSync(join(root,"observations.jsonl"),constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==process.getuid?.()||(s.mode&0o077)!==0)throw new Error("Observation log is not private");appendFileSync(fd,JSON.stringify({at:new Date(now).toISOString(),event,...data})+"\n");fsyncSync(fd);}finally{closeSync(fd);}
}
export function observationReport(root:string,since:string){
  const start=Date.parse(since);if(!Number.isFinite(start))throw new Error("Use an ISO start time");
  const path=join(root,"observations.jsonl"),all:Observation[]=existsSync(path)?readFileSync(path,"utf8").trim().split("\n").filter(Boolean).map(l=>JSON.parse(l)):[];
  const rows=all.filter(r=>Date.parse(r.at)>=start),receipts=new Map<string,string>();
  const gdeltEnabled=all.find(r=>r.event==="source-enabled"&&r.source==="gdelt");
  const counts=(events:Observation[])=>({hits:events.filter(r=>r.event==="qualified").length,wakes:events.filter(r=>r.event==="wake").length});
  const gdeltCoverage=gdeltEnabled?{scope:"all watch hits and wakes around GDELT enable time",enabledAt:gdeltEnabled.at,before:counts(rows.filter(r=>Date.parse(r.at)<Date.parse(gdeltEnabled.at))),after:counts(rows.filter(r=>Date.parse(r.at)>=Date.parse(gdeltEnabled.at)))}:null;
  for(const r of all)if(r.event==="receipt"&&typeof r.episode==="string"&&!receipts.has(r.episode))receipts.set(r.episode,r.at);
  return {since,sourceChanges:rows.filter(r=>r.event==="source-enabled"),gdeltCoverage,through:rows.at(-1)?.at??null,receiptToWake:[...receipts].filter(([episode,at])=>Date.parse(at)>=start||rows.some(r=>(r.episodes as string[]|undefined)?.includes(episode))).map(([episode,receivedAt])=>{const wake=all.find(r=>r.event==="wake"&&(r.episodes as string[]??[]).includes(episode));return {episode,receivedAt,wakeAt:wake?.at??null,milliseconds:wake?Date.parse(wake.at)-Date.parse(receivedAt):null};}),sourceAges:rows.filter(r=>r.event==="poll").map(r=>({at:r.at,sources:r.sources})),suppressed:rows.filter(r=>r.event==="suppression"),merged:rows.filter(r=>r.event==="merge"),repeated:rows.filter(r=>r.event==="repeat"),stuck:rows.filter(r=>r.event==="health"),verdicts:rows.filter(r=>r.event==="verdict"),messages:rows.filter(r=>r.event==="delivery"&&r.message),decisions:rows.filter(r=>r.event==="delivery"||r.event==="judge-start")};
}
