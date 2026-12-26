import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedBandStop } from "../scripts/btc-band-rule";

const root=join(import.meta.dir,"..");
async function runner(mode: "alert"|"limit"|"quiet"|"crash") {
  const home=mkdtempSync(join(tmpdir(),"desk-job-outcome-")),bin=join(home,".local/bin"),data=join(home,"data");
  mkdirSync(bin,{recursive:true}); symlinkSync(process.execPath,join(bin,"bun"));
  writeFileSync(join(bin,"claude"),`#!${process.execPath}
const mode=process.env.FIXTURE_MODE;
console.log(mode==='limit'?"You've reached your fixture limit.":mode==='alert'?'ALERT: Synthetic finding.':'QUIET');
process.exit(mode==='crash'?7:mode==='limit'?1:0);
`,{mode:0o700});
  try {
    const child=Bun.spawn(["bash","scripts/run-job.sh","review"],{cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,HOME:home,PATH:bin+":"+process.env.PATH!,DESK_DATA_DIR:data,OML_DIR:join(home,"legacy"),DESK_JOB_ENGINE:"claude",FIXTURE_MODE:mode},stdout:"pipe",stderr:"pipe"});
    const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    const records=readFileSync(join(data,"logs/runs.jsonl"),"utf8").trim().split("\n").map(line=>JSON.parse(line));
    return {code,out,err,record:records.at(-1)};
  } finally {rmSync(home,{recursive:true,force:true});}
}

test("completed research alerts and model limits retain their outcome with a successful schedule exit",async()=>{
  for(const mode of ["alert","limit","quiet"] as const) {
    const result=await runner(mode);
    expect(result.code).toBe(0);
    expect(result.record).toMatchObject({exitCode:0,outcome:mode==="quiet"?"ok":mode});
    if(mode==="limit")expect(result.record.limitKind).toBeDefined();
  }
});
test("a real engine crash remains a failed run",async()=>{
  const result=await runner("crash");
  expect(result.code).toBe(7); expect(result.record).toMatchObject({exitCode:7,outcome:"failed"});
});

test("both builder entry points skip held locks and leave the owner's lock intact",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"desk-builder-lock-"));
  try {
    writeFileSync(join(dir,"collect.lock"),"Synthetic owner\n");
    for(const name of ["collect","flags"]) {
      const child=Bun.spawn([process.execPath,`scripts/builders-${name}.ts`,dir],{cwd:root,stdout:"pipe",stderr:"pipe"});
      const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
      expect(code).toBe(0);expect(out).toContain("skipped");expect(err).toBe("");
      expect(readFileSync(join(dir,"collect.lock"),"utf8")).toBe("Synthetic owner\n");
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test("the band job records a held lock with exit zero and cannot mistake a storage failure for contention",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"desk-band-stop-"));
  try {
    mkdirSync(join(dir,"btc-band-rule"));writeFileSync(join(dir,"btc-band-rule/run.lock"),"Synthetic owner\n");
    const child=Bun.spawn([process.execPath,"scripts/btc-band-rule.ts"],{cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:dir,DESK_DATA_DIR:dir},stdout:"pipe",stderr:"pipe"});
    await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);
    expect(JSON.parse(readFileSync(join(dir,"logs/btc-band-rule-status.json"),"utf8")).status).toBe("waiting");
    expect(readFileSync(join(dir,"btc-band-rule/run.lock"),"utf8")).toBe("Synthetic owner\n");
    expect(expectedBandStop(Object.assign(new Error("write failed"),{code:"EACCES"}))).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test("missing publication and portfolio disagreements are band findings; unreadable state and broken inputs remain errors",()=>{
  for(const reason of ["no saved account reading within three days and no end-of-day statement within four days; no notice sent.",
    "open lots differ from the saved holding by more than 10%; sale sizing stopped.",
    "reconciled sale cash would be negative; check trade corrections."])
    expect(expectedBandStop(new Error(`Bitcoin band rule: ${reason}`))).toBe(true);
  expect(expectedBandStop(new Error("Bitcoin daily closes: the required UTC close is unavailable."))).toBe(true);
  expect(expectedBandStop(new Error("Bitcoin band rule: private sale-cash ledger is invalid; no notice sent."))).toBe(false);
  expect(expectedBandStop(new Error("Bitcoin band rule: invalid run date."))).toBe(false);
});
