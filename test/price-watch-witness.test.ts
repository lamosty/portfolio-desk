import { useTelegramOwner } from "./fixtures/telegram-owner";
import { syntheticCheckPair, writeCheckPair } from "./fixtures/check-pair";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { listenTelegram } from "../scripts/telegram-listen";
import { ownerInputWitnesses, readJournal, type OwnerInputWitness } from "../src/idea-journal";
import { digest } from "../src/price-watch-model";
import type { TelegramApi, ThreadMessage } from "../src/telegram";

const at = "2027-02-10T15:01:00.000Z", root = join(import.meta.dir,"..");
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"desk-witness-"));mkdirSync(join(dir,"notes"));mkdirSync(join(dir,"telegram"));
  writeCheckPair(dir, ["SYN", ...Array.from({length:5}, (_,i)=>"SYN"+i)]);
  return {dir,clean:()=>rmSync(dir,{recursive:true,force:true})};
}
test("input witnesses prove retained whole human input, never infer consent or witness forwarded/error/ambiguous material", () => {
  const f=fixture();try {
    const human:ThreadMessage={direction:"in",time:at,text:"  Synthetic whole words.\n"};
    const forwarded:ThreadMessage={...human,text:"Forwarded synthetic words.",forwarded:true};
    const failed:ThreadMessage={...human,text:"Unread synthetic words.",readError:"Synthetic unread material."};
    const outbound:ThreadMessage={...human,text:"Desk history.",direction:"out"};
    const blank:ThreadMessage={...human,text:" \n "},tooLong:ThreadMessage={...human,text:"x".repeat(2001)};
    const otherOwner={...human,telegram:{chat:{id:8,type:"private"},from:{id:8}}}; const group={...human,telegram:{chat:{id:7,type:"group"},from:{id:7}}}; const other={...human,telegram:{chat:{id:7,type:"private"},from:{id:8}}};
    const retained=[human,forwarded,failed,outbound,blank,tooLong,otherOwner,group,other];
    writeFileSync(join(f.dir,"telegram/thread.jsonl"),retained.map(r=>JSON.stringify(r)+"\n").join(""));
    const witnesses=ownerInputWitnesses(f.dir,[...retained,human,{...human,text:"Not retained."}]);
    expect(witnesses).toEqual([{words:human.text,time:at,evidence:{kind:"telegram",reference:at,digest:digest(human.text)}}]);
    expect(Object.keys(witnesses[0]!).sort()).toEqual(["evidence","time","words"]);
    writeFileSync(join(f.dir,"telegram/thread.jsonl"),[human,human].map(r=>JSON.stringify(r)+"\n").join(""));
    expect(ownerInputWitnesses(f.dir,[human])).toEqual([]);
  } finally {f.clean();}
});
test("actual owner_reply witness copies into log_idea over MCP without agent file/hash tools; exact whitespace survives", async () => {
  const f=fixture(),client=new Client({name:"witness-test",version:"1"}),controller=new AbortController();
  let listening:Promise<void>|undefined;
  try {
    writeFileSync(join(f.dir,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:0}}));
    writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:00:00Z");
    await client.connect(new StdioClientTransport({command:process.execPath,args:["test/fixtures/note-duplicates-probe.ts",f.dir],cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.dir,DESK_IBKR_CLIENT_ID:"41"},stderr:"pipe"}));
    const terms={...syntheticCheckPair,symbol:"SYN",action:"buy",thesis:"Synthetic proposed trade terms.",source:"interactive",model:"Fixture / witness",entryMin:90,entryMax:95,sizePctNav:1,horizonDays:30,price:93};
    const proposed=await client.callTool({name:"log_idea",arguments:terms});expect(proposed.isError).toBeFalsy();
    const id=JSON.parse((proposed.content as {text:string}[])[0]!.text).logged;
    writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:02:00Z");
    const words="  I agree to these synthetic trade terms.\n",forwarded="Synthetic forwarded agreement.",failed="Synthetic unread agreement.";
    let update=false,answer!:Promise<void>,resolve!:()=>void,reject!:(e:unknown)=>void;
    answer=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
    const api:TelegramApi=async(method,_body,signal)=>{
      if(method!=="getUpdates")return {ok:true,status:200,result:{}};
      if(!update){update=true;const base={chat:{id:7,type:"private"},from:{id:7,is_bot:false},date:Date.parse(at)/1000};return {ok:true,status:200,result:[
        {update_id:1,message:{...base,text:words}},
        {update_id:2,message:{...base,text:forwarded,forward_origin:{type:"user"}}},
        {update_id:3,message:{...base,caption:failed,document:{file_id:"synthetic",mime_type:"application/pdf"}}},
      ]};}
      await new Promise<void>(r=>{signal?.addEventListener("abort",()=>r(),{once:true});if(signal?.aborted)r();});return {ok:true,status:200,result:[]};
    };
    listening=listenTelegram({api,chatId:"7",dataDir:f.dir,signal:controller.signal,now:()=>Date.parse("2027-02-10T15:02:00Z"),quietMs:1,run:async file=>{
      try {
        // The secured agent receives this JSON from the existing context. Its
        // amendment uses only copied fields and the existing desk tool.
        const context=JSON.parse(readFileSync(file,"utf8")) as {kind:string;ownerInputWitnesses:OwnerInputWitness[]};
        expect(context.kind).toBe("owner_reply");expect(context.ownerInputWitnesses).toHaveLength(1);
        const witness=context.ownerInputWitnesses[0]!;expect(witness.words).toBe(words);expect(witness.time).toBe(at);
        for(const bad of [forwarded,failed]){
          const rejected=await client.callTool({name:"log_idea",arguments:{...terms,amends:id,ownerAgreement:{words:bad,agreedAt:at,evidence:{kind:"telegram",reference:at,digest:digest(bad)}}}});
          expect(rejected.isError).toBe(true);
        }
        const blank=await client.callTool({name:"log_idea",arguments:{...terms,amends:id,ownerAgreement:{words:" \n ",agreedAt:witness.time,evidence:witness.evidence}}});expect(blank.isError).toBe(true);
        const accepted=await client.callTool({name:"log_idea",arguments:{...terms,amends:id,ownerAgreement:{words:witness.words,agreedAt:witness.time,evidence:witness.evidence}}});
        expect(accepted.isError).toBeFalsy();
        const agreed=readJournal(f.dir).ideas.at(-1)!;expect(agreed.watchIdentity?.consentStatus).toBe("agreed");expect(agreed.ownerAgreement?.words).toBe(words);
        resolve();return {exitCode:0,text:"Synthetic reply."};
      } catch(e){reject(e);throw e;}
    }});
    await answer;
  } finally {controller.abort();await listening;await client.close();f.clean();}
});

test("five pending plans: real Telegram ingress -> retained witness -> latest draft amendments/publication -> owned poll -> one validated listener alert", async () => {
 const f=fixture(),controller=new AbortController(),liveClient=new Client({name:"alarm-ingress",version:"1"});let draftClient:Client|undefined,listening:Promise<void>|undefined;
 const {publishJob}=await import("../src/job-publication"),{pollPriceWatch,enqueueAfterPublicationAsync,packetsAwaitingPublication}=await import("../src/price-watch-runner");
 const cfg={priceWatch:{enabled:true,cadence:{timeZone:"America/New_York",weekdays:[1,2,3,4,5],start:"09:30",end:"16:00",everyMinutes:60,verifiedAt:"2027-01-01T00:00:00Z"}},marketdata:{dailyBudget:0,maxQuoteSymbols:10}};
 const nativeNow=Date.now;let clock=Date.parse("2027-02-10T15:02:00Z"),enabled=false,updates=false,normalSent=0,alertSent=0;const kinds:string[]=[];
 const words="I agree to these five synthetic plans.",foreign="Synthetic foreign agreement.",forwarded="Synthetic forwarded agreement.";
 const parse=(r:any)=>JSON.parse(r.content[0].text);
 const connect=async(dir:string,c:Client)=>c.connect(new StdioClientTransport({command:process.execPath,args:["test/fixtures/note-duplicates-probe.ts",dir],cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.dir,DESK_IBKR_CLIENT_ID:"41"},stderr:"pipe"}));
 const prepare=(dir:string,id:string,job:string,context?:string)=>{const p=Bun.spawnSync([process.execPath,"ops/job-run.ts","prepare",dir,id,job,...(context?[context]:[])],{cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.dir,DESK_DATA_DIR:f.dir,OML_DIR:join(f.dir,"source")}});expect(p.exitCode).toBe(0);};
 const until=async(check:()=>boolean)=>{for(let n=0;n<500&&!check();n++)await new Promise(r=>setTimeout(r,5));expect(check()).toBe(true);};
 try{
  Date.now=()=>clock;
  writeFileSync(join(f.dir,"desk.config.json"),JSON.stringify(cfg));writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:00:00Z");
  await connect(f.dir,liveClient);const plans:any[]=[];
  for(let n=0;n<5;n++){const terms={...syntheticCheckPair,symbol:"SYN"+n,action:"buy",source:"interactive",model:"Fixture / ingress",thesis:"Synthetic unchanged plan.",entryMin:n?100+n:90,entryMax:n?105+n:95,sizePctNav:1,horizonDays:30,price:93};const result=await liveClient.callTool({name:"log_idea",arguments:terms});expect(result.isError).toBeFalsy();plans.push({terms,id:parse(result).logged});}
  expect(readJournal(f.dir).ideas.every(i=>!i.watchIdentity?.agreement)).toBe(true);
  writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:02:00Z");
  const api:TelegramApi=async(method,_body,signal)=>{
   if(method==="getUpdates"){if(!updates){updates=true;const b={chat:{id:7,type:"private"},from:{id:7,is_bot:false},date:Date.parse(at)/1000};return{ok:true,status:200,result:[{update_id:1,message:{...b,chat:{id:8},text:foreign}},{update_id:2,message:{...b,from:{is_bot:true},text:foreign}},{update_id:3,message:{...b,text:words}},{update_id:4,message:{...b,text:forwarded,forward_origin:{type:"user"}}}]};}await new Promise(r=>setTimeout(r,5));return{ok:true,status:200,result:[]};}
   if(method==="sendMessage"){if(kinds.at(-1)==="agreed_price_trigger")alertSent++;else normalSent++;return{ok:true,status:200,result:{message_id:100+normalSent+alertSent}};}
   return{ok:true,status:200,result:{}};
  };
  listening=listenTelegram({api,chatId:"7",dataDir:f.dir,signal:controller.signal,now:()=>clock,quietMs:1,alertsEnabled:()=>enabled,run:async file=>{
   const context=JSON.parse(readFileSync(file,"utf8"));kinds.push(context.kind);
   if(context.kind==="agreed_price_trigger"){expect(context.packets).toHaveLength(1);expect(context.packets[0].decision.symbol).toBe("SYN0");return{exitCode:0,text:"Synthetic agreed price alert; no execution claimed."};}
   if(context.kind==="alarm_reply"){expect(context.ownerInputWitnesses).toEqual([]);expect(context.newMessages).toEqual([]);expect(context.alarmReads).toHaveLength(1);expect(context.alarmReads[0].packets[0].decision.symbol).toBe("SYN0");return{exitCode:0,text:"Synthetic delivered-alarm reading; no new owner consent."};}
   expect(context.ownerInputWitnesses).toHaveLength(1);const w=context.ownerInputWitnesses[0];expect(w.words).toBe(words);expect(w.time).toBe(at);
   const draft=join(f.dir,"job-drafts","reply");prepare(draft,"synthetic-owner-reply","reply",file);draftClient=new Client({name:"reply-draft",version:"1"});await connect(draft,draftClient);
   for(const p of plans){
    for(const bad of [{words:forwarded,agreedAt:at,evidence:{kind:"telegram",reference:at,digest:digest(forwarded)}},{words:foreign,agreedAt:at,evidence:{kind:"telegram",reference:at,digest:digest(foreign)}},{words,agreedAt:"2027-02-10T14:59:00Z",evidence:{kind:"telegram",reference:"2027-02-10T14:59:00Z",digest:digest(words)}}])expect((await draftClient.callTool({name:"log_idea",arguments:{...p.terms,amends:p.id,ownerAgreement:bad}})).isError).toBe(true);
    const accepted=await draftClient.callTool({name:"log_idea",arguments:{...p.terms,amends:p.id,ownerAgreement:{words:w.words,agreedAt:w.time,evidence:w.evidence}}});expect(accepted.isError).toBeFalsy();
   }
   expect(readJournal(f.dir).ideas.every(i=>!i.watchIdentity?.agreement)).toBe(true); // unpublished draft is not live
   await draftClient.close();draftClient=undefined;await publishJob(draft,f.dir,new AbortController().signal);
   expect(readJournal(f.dir).ideas.filter(i=>i.watchIdentity?.agreement)).toHaveLength(5);
   return{exitCode:0,text:"Synthetic owner confirmation recorded."};
  }});
  await until(()=>normalSent===1);clock=Date.parse("2027-02-10T15:30:30Z");writeFileSync(join(f.dir,"clock.txt"),new Date(clock).toISOString());
  const refresh=async(symbols:string[])=>({outcome:"observed",quotes:symbols.map(symbol=>({symbol,source:"ibkr" as const,marketDataType:1,last:93,lastTradeAt:"2027-02-10T15:30:00Z",fieldSources:{last:"ibkr"},fieldTimes:{last:"2027-02-10T15:30:00Z"}}))});
  const polled=await pollPriceWatch(f.dir,"synthetic-newswatch","2027-02-10T15:30:00Z",new AbortController().signal,refresh,cfg as any,true,()=>clock);expect(polled.outcome).toBe("observed");
  expect(await enqueueAfterPublicationAsync(f.dir,"synthetic-newswatch",new AbortController().signal,()=>clock,()=>[])).toEqual([]);
  // The newswatch gate sees the alarm before publication, so it cannot skip the run that delivers it.
  const awaiting=packetsAwaitingPublication(f.dir,"synthetic-newswatch",clock,()=>[]);expect(awaiting).toHaveLength(1);expect(readJournal(f.dir).receipts.some(r=>r.journalKind==="enqueue")).toBe(false);
  const news=join(f.dir,"job-drafts","newswatch");prepare(news,"synthetic-newswatch","newswatch");
  const noteClient=new Client({name:"newswatch-draft",version:"1"});await connect(news,noteClient);try{const note=await noteClient.callTool({name:"write_note",arguments:{title:"Newswatch 2027-02-10 10:30 ET",body:"Synthetic unchanged watch; only one agreed underlying condition touched.",source:"background",job:"newswatch",model:"Fixture / publication",ideaIds:readJournal(f.dir).ideas.filter(i=>i.watchIdentity?.agreement).map(i=>i.id)}});expect(note.isError).toBeFalsy();}finally{await noteClient.close();}
  await publishJob(news,f.dir,new AbortController().signal);
  const enqueued=await enqueueAfterPublicationAsync(f.dir,"synthetic-newswatch",new AbortController().signal,()=>clock,()=>[]);expect(enqueued).toHaveLength(1);
  expect(enqueued[0]!.key).toBe(awaiting[0]!.key);expect(packetsAwaitingPublication(f.dir,"synthetic-newswatch",clock,()=>[])).toEqual([]);
  // Delivery still uses the original paired live trade's stored broker cache.
  const {createHash}=await import("node:crypto");mkdirSync(join(f.dir,"cache/ibkr-market"),{recursive:true});
  const q=refresh(["SYN0"]);writeFileSync(join(f.dir,"cache/ibkr-market",createHash("sha1").update("quote:SYN0").digest("hex")+".json"),JSON.stringify({at:clock,value:(await q).quotes[0]}));
  enabled=true;await until(()=>alertSent===1);await until(()=>normalSent===2);
  expect(alertSent).toBe(1);expect(kinds).toEqual(["owner_reply","agreed_price_trigger","alarm_reply"]);
  const receipts=readJournal(f.dir).receipts;expect(receipts.filter(r=>r.journalKind==="delivery_claim")).toHaveLength(1);expect(receipts.some(r=>r.journalKind==="terminal"&&r.outcome==="delivered")).toBe(true);
  expect(await enqueueAfterPublicationAsync(f.dir,"synthetic-newswatch",new AbortController().signal,()=>clock,()=>[])).toEqual([]);
 }finally{controller.abort();await listening;await draftClient?.close();await liveClient.close();Date.now=nativeNow;f.clean();}
},15000);

test("literal opposite/quoted/stale/wrong-chat inputs never acquire automatic alarm consent",async()=>{
 for(const mode of ["opposite","quoted","stale","wrong-chat"]){
  const f=fixture(),c=new Client({name:"negative-ingress",version:"1"}),stop=new AbortController();let work:Promise<void>|undefined,updated=false,ran=0,sent=0,callbackFailure:unknown;
  try{
   writeFileSync(join(f.dir,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:0}}));writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:00:00Z");
   await c.connect(new StdioClientTransport({command:process.execPath,args:["test/fixtures/note-duplicates-probe.ts",f.dir],cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:f.dir,DESK_IBKR_CLIENT_ID:"41"},stderr:"pipe"}));
   const terms={...syntheticCheckPair,symbol:"SYN",action:"buy",thesis:"Synthetic proposed terms.",source:"interactive",model:"Fixture / opposite",entryMin:90,entryMax:95,sizePctNav:1,horizonDays:30,price:93};
   const proposal=await c.callTool({name:"log_idea",arguments:terms}),id=JSON.parse((proposal.content as any)[0].text).logged;expect(proposal.isError).toBeFalsy();
   writeFileSync(join(f.dir,"clock.txt"),"2027-02-10T15:02:00Z");const words=mode==="opposite"?"I do not agree with these synthetic terms.":"I agree to these synthetic terms.";
   const api:TelegramApi=async(method,_body,signal)=>{if(method==="getUpdates"){if(!updated){updated=true;return {ok:true,status:200,result:[{update_id:1,message:{chat:{id:mode==="wrong-chat"?8:7,type:"private"},from:{id:7,is_bot:false},date:Date.parse(mode==="stale"?"2027-02-10T14:59:00Z":at)/1000,text:words,...(mode==="quoted"?{forward_origin:{type:"user"}}:{})}}]};}await new Promise(r=>setTimeout(r,5));return {ok:true,status:200,result:[]};}if(method==="sendMessage")sent++;return {ok:true,status:200,result:{message_id:42}};};
   work=listenTelegram({api,chatId:"7",dataDir:f.dir,signal:stop.signal,quietMs:1,now:()=>Date.parse("2027-02-10T15:02:00Z"),alertsEnabled:()=>false,run:async file=>{
    ran++;try{const context=JSON.parse(readFileSync(file,"utf8")),w=context.ownerInputWitnesses[0];
    if(mode==="quoted")expect(w).toBeUndefined();
    else if(mode==="stale")expect((await c.callTool({name:"log_idea",arguments:{...terms,amends:id,ownerAgreement:{words:w.words,agreedAt:w.time,evidence:w.evidence}}})).isError).toBe(true);
    else { // The stand-in agent records an explicit negative response; witness is not an assent classifier.
     expect(w.words).toBe(words);const termsHash=readJournal(f.dir).ideas.at(-1)!.watchIdentity!.termsHash;
     expect((await c.callTool({name:"log_idea",arguments:{...terms,amends:id,ownerResponse:{words:w.words,at:w.time,evidence:w.evidence,termsHash}}})).isError).toBeFalsy();
    }
    return{exitCode:0,text:"Synthetic no-agreement reply."};}catch(e){callbackFailure=e;throw e;}
   }});
   for(let n=0;n<100&&!(mode==="wrong-chat"?updated:sent);n++)await new Promise(r=>setTimeout(r,5));await new Promise(r=>setTimeout(r,20));
   expect(callbackFailure).toBeUndefined();expect(ran).toBe(mode==="wrong-chat"?0:1);expect(readJournal(f.dir).ideas.every(i=>!i.watchIdentity?.agreement)).toBe(true);
   expect(readJournal(f.dir).receipts.filter(r=>r.journalKind==="enqueue"||r.journalKind==="delivery_claim")).toEqual([]);
   if(mode==="opposite")expect(readJournal(f.dir).ideas.at(-1)!.ownerResponse?.words).toBe(words);
  }finally{stop.abort();await work;await c.close();f.clean();}
 }
},10000);

useTelegramOwner();
