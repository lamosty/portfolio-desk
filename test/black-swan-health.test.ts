import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { health } from "../src/black-swan/health";
import { saveLevelJson } from "../src/level-watch";

const abort=()=>new AbortController().signal;
const status=(root:string,now:number,since?:number)=>saveLevelJson(root,"status.json",{at:new Date(now).toISOString(),sources:{fred:since===undefined?{status:"ok"}:{status:"unavailable",failingSince:since}}});

test.each([
  ["one hour during regular trading", "2026-10-29T13:45:00Z", "2026-10-29T14:45:00Z", "one hour"],
  ["under one hour", "2026-10-29T13:45:00Z", "2026-10-29T14:44:59Z", null],
  ["an older failure reaches the open", "2026-10-29T12:30:00Z", "2026-10-29T13:30:00Z", "one hour"],
  ["failure began before the close", "2026-10-29T19:30:00Z", "2026-10-29T20:30:00Z", "one hour"],
  ["failure began at the close", "2026-10-29T20:00:00Z", "2026-10-29T21:00:00Z", null],
  ["under six overnight hours", "2026-10-29T00:00:00Z", "2026-10-29T05:59:59Z", null],
  ["six overnight hours", "2026-10-29T00:00:00Z", "2026-10-29T06:00:00Z", "six hours"],
  ["weekend", "2026-11-01T14:00:00Z", "2026-11-01T15:00:00Z", null],
  ["holiday", "2026-11-26T14:30:00Z", "2026-11-26T15:30:00Z", null],
  ["early close already passed", "2026-11-27T18:00:00Z", "2026-11-27T19:00:00Z", null],
  ["interval crosses early close", "2026-11-27T17:30:00Z", "2026-11-27T18:30:00Z", "one hour"],
  ["open follows US daylight-saving change", "2026-11-02T13:30:00Z", "2026-11-02T14:30:00Z", "one hour"],
  ["earlier session in a multi-day failure", "2026-10-30T19:59:00Z", "2026-10-31T23:00:00Z", "one hour"],
] as const)("source health: %s",async(_name,start,end,expected)=>{
  const root=mkdtempSync(join(tmpdir(),"black-swan-health-")),now=Date.parse(end);let sends=0;
  try{
    status(root,now,Date.parse(start));
    const io={lead:async(text:string)=>{sends++;expect(text).toContain("No phone notification has been sent");return "accepted";}};
    const r=await health(root,now,io,abort());
    if(expected){expect(r.problems).toHaveLength(1);expect(r.problems[0]).toContain(expected);expect(sends).toBe(1);}
    else{expect(r.problems).toEqual([]);expect(sends).toBe(0);}
    await health(root,now,io,abort());expect(sends).toBe(expected?1:0);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("source health keeps one lead report across thresholds and rearms after recovery",async()=>{
  const root=mkdtempSync(join(tmpdir(),"black-swan-health-"));let sends=0;
  const io={lead:async()=>{sends++;return "accepted";}};
  try{
    const start=Date.parse("2026-10-29T04:00:00Z"),morning=start+6*3600000,open=Date.parse("2026-10-29T13:30:00Z");
    status(root,morning,start);await health(root,morning,io,abort());expect(sends).toBe(1);
    status(root,open,start);await health(root,open,io,abort());expect(sends).toBe(1);
    status(root,open+600000);await health(root,open+600000,io,abort());
    expect(JSON.parse(readFileSync(join(root,"health.json"),"utf8"))).toEqual({});
    status(root,open+2*3600000,open+3600000);await health(root,open+2*3600000,io,abort());expect(sends).toBe(2);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("uncertain health reports are not retried, failed reports are, and dry runs never send",async()=>{
  for(const outcome of ["uncertain","failed"]){
    const root=mkdtempSync(join(tmpdir(),"black-swan-health-")),now=Date.parse("2026-10-29T15:00:00Z");let sends=0;
    const io={lead:async()=>{sends++;return outcome;}};
    try{
      status(root,now,now-3600000);await health(root,now,io,abort(),true);expect(sends).toBe(0);
      await health(root,now,io,abort());await health(root,now,io,abort());expect(sends).toBe(outcome==="failed"?2:1);
    }finally{rmSync(root,{recursive:true,force:true});}
  }
});
