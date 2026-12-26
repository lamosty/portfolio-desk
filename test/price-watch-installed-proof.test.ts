import { useTelegramOwner } from "./fixtures/telegram-owner";
import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeskConfig } from "../src/config";
import type { Quote } from "../src/data/marketdata";
import type { AlarmInterval } from "../src/calc/price-watch-evidence";
import { digest, gateReason, latestDecisions, normalizeDecision, type Decision } from "../src/price-watch-model";
import { appendJournalRows, readJournal, validateIdeaDelta, withJournalLock } from "../src/idea-journal";
import { publishJob } from "../src/job-publication";
import { pollPriceWatch, enqueueAfterPublication, claimPricePreparation, deliverPriceBatch } from "../src/price-watch-runner";
import synthetic from "./fixtures/price-watch/FICY-2026-10-15.json";

// All candles, consent, spot quotes, transport and clocks below are invented.
// No account, credentials, downloaded provider data or network are used.
const cfg = { priceWatch: { enabled: true, cadence: { timeZone: "America/New_York", weekdays: [1,2,3,4,5], start: "09:30", end: "16:00", everyMinutes: 2, verifiedAt: "2026-10-14T00:00:00Z" } }, marketdata: { maxQuoteSymbols: 10 } } as DeskConfig;
const seed: Decision = { id: "proof-base", symbol: "FICY", action: "buy", direction: "long", source: "interactive", createdAt: "2026-10-15T12:59:00Z", horizonDays: 30, thesis: "Synthetic alarm proof only.", entryMax: 24.10, sizePctNav: 1 };
function addPlan(root: string, plan: Decision, armed = true, quietInterruption?: true) {
  const agreedAt = "2026-10-15T13:00:00Z", words = `Synthetic proof: alert me on ${plan.id}'s unchanged terms. No order.`;
  appendFileSync(join(root,"telegram/thread.jsonl"), JSON.stringify({direction:"in",time:agreedAt,text:words})+"\n", {mode:0o600});
  withJournalLock(root,()=>{
    const previous = readJournal(root).ideas;
    const base=validateIdeaDelta(root,previous,[plan]); appendJournalRows(root,base);
    if(armed) appendJournalRows(root,validateIdeaDelta(root,[...previous,...base],[{...plan,id:plan.id+"-agreed",amends:plan.id,createdAt:"2026-10-15T13:01:00Z",ownerAgreement:{agreedAt,words,quietInterruption,evidence:{kind:"telegram",reference:agreedAt,digest:digest(words)}}}]));
  });
}
function fixture(armed = true, plan = seed, quietInterruption?: true) {
  const root = mkdtempSync(join(tmpdir(), "desk-installed-alarm-proof-"));
  mkdirSync(join(root,"notes")); mkdirSync(join(root,"telegram"));
  addPlan(root, plan, armed, quietInterruption);
  return root;
}
async function publish(root:string,id:string) {
  const draft=join(root,"draft"); mkdirSync(join(draft,"notes"),{recursive:true});
  const ideas=readFileSync(join(root,"ideas.jsonl"),"utf8");
  writeFileSync(join(draft,"baseline.json"),JSON.stringify({runId:"proof-publication-"+id,invocationId:id,liveDataDir:root,ideas,notes:{}}),{mode:0o600});
  writeFileSync(join(draft,"ideas.jsonl"),ideas);
  writeFileSync(join(draft,"notes/proof.md"),"---\ntitle: Synthetic alarm proof\nsource: background\njob: research\n---\nSynthetic observation checked in isolation.\n");
  await publishJob(draft,root,new AbortController().signal);
}
const live = (at:string):Quote => ({symbol:"FICY",source:"ibkr",marketDataType:1,last:23.95,lastTradeAt:at,fieldSources:{last:"ibkr"},fieldTimes:{last:at}});
const indicative = (at:string):Quote => ({symbol:"FICY",source:"marketdata",indicativeMid:23.95,indicativeAt:at,priceEvidenceBasis:"provider_smartmid_indicative",fieldSources:{indicativeMid:"marketdata_smartmid"}});

test("scheduled paid refresh excludes proposals, revoked heads and future entries",async()=>{
  for(const scenario of ["proposed","revoked","future"]){
    // Agree the future terms themselves; changing them after assent would
    // merely test retired consent again, rather than the entry-date gate.
    const root=fixture(scenario!=="proposed", {...seed, ...(scenario==="future"?{entryNotBefore:"2026-10-16"}:{})});
    try {
      if(scenario==="revoked")withJournalLock(root,()=>{
        const j=readJournal(root),old=j.ideas.at(-1)!;
        appendJournalRows(root,[normalizeDecision({...old,id:"proof-ineligible",amends:old.id,createdAt:"2026-10-15T13:02:00Z",ownerAgreement:undefined,revokeAgreement:true},old)]);
      });
      if(scenario==="future") expect(gateReason(latestDecisions(readJournal(root).ideas)[0]!,Date.parse("2026-10-15T13:32:00Z"),"normal",true)).toBe("before_entry_date");
      let calls=0;
      const result=await pollPriceWatch(root,"no-paid-work","2026-10-15T13:32:00Z",new AbortController().signal,async()=>{calls++;return{quotes:[],outcome:"unexpected"};},cfg,true,()=>Date.parse("2026-10-15T13:32:00Z"));
      expect(result.outcome).toBe("empty_selection"); expect(calls).toBe(0);
      expect(readJournal(root).receipts.find(r=>r.journalKind==="poll_claim")?.symbols).toEqual([]);
    } finally {rmSync(root,{recursive:true,force:true});}
  }
});

test("mixed heads preserve eligible entries and closes without spending slots on ineligible plans", async () => {
  const root = fixture(false);
  try {
    addPlan(root, {...seed, id:"a-future", symbol:"FUTURE", entryNotBefore:"2026-10-16"});
    addPlan(root, {...seed, id:"b-revoked", symbol:"REVOKED"});
    addPlan(root, {...seed, id:"c-replaced", symbol:"REPLACED"});
    addPlan(root, {...seed, id:"d-entry", symbol:"ENTRY", entryCondition:"Synthetic result still unconfirmed"});
    addPlan(root, {...seed, id:"e-close", symbol:"CLOSE", action:"market_watch", entryMax:undefined,
      marketWatch:{kind:"close_below", levels:[24.1], currency:"USD", adjustment:"splits", eventUntil:"2026-10-15", deliveryPolicy:"next_regular_close"}});
    withJournalLock(root, () => {
      const heads = latestDecisions(readJournal(root).ideas);
      for (const symbol of ["REVOKED", "REPLACED", "ENTRY"]) {
        const old = heads.find(i => i.symbol === symbol)!;
        const delta = {...old, id:old.id+"-latest", amends:old.id, createdAt:"2026-10-15T13:02:00Z", ownerAgreement:undefined,
          ...(symbol === "REVOKED" ? {revokeAgreement:true as const} : symbol === "REPLACED" ? {entryMax:13} : {thesis:"Metadata-only amendment retains assent."})};
        appendJournalRows(root, validateIdeaDelta(root, readJournal(root).ideas, [delta]));
      }
    });
    let calls = 0;
    const at = "2026-10-15T13:32:00Z";
    const result = await pollPriceWatch(root,"mixed",at,new AbortController().signal,async (symbols, _signal, request) => {
      calls++;
      expect(symbols).toEqual(["ENTRY", "CLOSE"]);
      expect(request?.closeSymbols).toEqual(["CLOSE"]);
      expect(request?.windows).toEqual({ENTRY:{from:"2026-10-15T13:30:00.000Z",to:at.replace("Z", ".000Z")}});
      return {quotes:[], outcome:"observed"};
    },{...cfg, marketdata:{...cfg.marketdata,maxQuoteSymbols:2}},true,()=>Date.parse(at));
    expect(result.outcome).toBe("observed");
    expect(calls).toBe(1);
    expect(readJournal(root).receipts.find(r=>r.journalKind==="poll_claim")?.symbols).toEqual(["ENTRY", "CLOSE"]);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("scheduled selection honors owner mode without suppressing permitted exits or conditional alarms", async () => {
  const scenarios: {name:string; mode:string; until?:string; plan?:Partial<Decision>; quietInterruption?:true; eligible:boolean}[] = [
    {name:"normal",mode:"normal",eligible:true},
    {name:"active",mode:"active",eligible:true},
    {name:"quiet entry",mode:"quiet",eligible:false},
    {name:"expired quiet",mode:"quiet",until:"2026-10-14",eligible:true},
    ...["sell", "trim", "exit", "reduce", "cut"].map(action=>({name:action,mode:"quiet",plan:{action},eligible:true})),
    {name:"explicit quiet interruption",mode:"quiet",quietInterruption:true,eligible:true},
    {name:"unconfirmed condition",mode:"normal",plan:{entryCondition:"Synthetic pending result"},eligible:true},
    {name:"entry date reached",mode:"normal",plan:{entryNotBefore:"2026-10-15",fillBy:"2026-10-15"},eligible:true},
    {name:"expired entry",mode:"normal",plan:{fillBy:"2026-10-14"},eligible:false},
  ];
  for (const scenario of scenarios) {
    const root = fixture(true,{...seed,...scenario.plan},scenario.quietInterruption);
    try {
      writeFileSync(join(root,"notes/mode.md"),`---\ntitle: Owner mode: ${scenario.mode} until ${scenario.until ?? "2026-10-15"}\ncreatedAt: 2026-10-15T13:00:00Z\n---\nSynthetic mode only.\n`);
      let calls = 0;
      const at = "2026-10-15T13:32:00Z";
      const result = await pollPriceWatch(root,scenario.name,at,new AbortController().signal,async symbols => {
        calls++; expect(symbols).toEqual(["FICY"]); return {quotes:[],outcome:"observed"};
      },cfg,true,()=>Date.parse(at));
      expect({scenario:scenario.name, outcome:result.outcome, calls}).toEqual({scenario:scenario.name,outcome:scenario.eligible?"observed":"empty_selection",calls:scenario.eligible?1:0});
    } finally { rmSync(root,{recursive:true,force:true}); }
  }
});

for(const kind of ["trade","indicative","interval"] as const)test(`isolated armed alarm: ${kind}, publication gate, invented minutes and one fake send`,async()=>{
  const root=fixture();
  try {
    const at=kind==="interval"?"2026-10-15T13:48:00Z":"2026-10-15T13:32:00Z", now=Date.parse(at), id="proof-"+kind;
    const spotAt="2026-10-15T13:31:50Z";
    const result=await pollPriceWatch(root,id,at,new AbortController().signal,async(symbols,_signal,request)=>{
      expect(symbols).toEqual(["FICY"]);
      const window=request!.windows.FICY!;
      expect(window.from).toBe("2026-10-15T13:30:00.000Z");
      const interval:AlarmInterval={symbol:"FICY",...window,observedAt:at,source:"marketdata",currency:"USD",adjustment:"splits",rows:synthetic.rows.slice(0,2) as AlarmInterval["rows"]};
      // Disconnected broker supplies no trade; the fallback stays explicitly
      // SmartMid. Late candles stay historical even if the current spot rose.
      return {outcome:"observed",quotes:kind==="trade"?[live(spotAt)]:kind==="indicative"?[indicative(spotAt)]:[],intervals:kind==="interval"?[interval]:[]};
    },cfg,true,()=>now);
    expect(result.outcome).toBe("observed");
    expect(enqueueAfterPublication(root,id,now,()=>[],"normal")).toEqual([]);
    await publish(root,id);
    const packets=enqueueAfterPublication(root,id,now,()=>[],"normal"); expect(packets).toHaveLength(1);
    const packet=packets[0]!; expect(packet.kind).toBe(kind);
    if(kind==="indicative"){expect(packet.evidenceBasis).toBe("provider_smartmid_indicative");expect(packet.observation?.lastTradeAt).toBeUndefined();}
    if(kind==="interval"){
      expect(packet.evidenceBasis).toBe("delayed_settled_trade_minute");
      expect(packet.observedAt).toBe("2026-10-15T13:30:00.000Z"); expect(packet.price).toBe(23.70);
      expect(packet.observedAt).not.toBe(at);
    }
    const state={now,ownerPending:()=>false,getQuote:()=>live(spotAt)};
    const batch=claimPricePreparation(root,state)!; expect(batch.packets).toHaveLength(1);
    // This fake answer documents required wording; the production listener's
    // model-generated wording and real phone latency remain acceptance checks.
    const text=kind==="interval"?`Historical touch: Ficy $${packet.price}, minute starting ${packet.observedAt}; delayed Market Data candles. This is not the current price.`:kind==="indicative"?`Ficy indicative SmartMid model midpoint $${packet.price}, Market Data ${packet.observedAt}; not an exchange trade or fill.`:`Ficy live IBKR exchange trade $${packet.price} at ${packet.observedAt}; not a fill.`;
    let sent=0; const api=async()=>{sent++;return{ok:true,status:200,result:{message_id:1}};};
    expect(await deliverPriceBatch(root,batch,text,state,api,"synthetic-chat",new AbortController().signal)).toBe(true);
    expect(await deliverPriceBatch(root,batch,text,state,api,"synthetic-chat",new AbortController().signal)).toBe(false);
    expect(enqueueAfterPublication(root,id,now,()=>[],"normal")).toEqual([]);expect(sent).toBe(1);
    console.log(JSON.stringify({proof:kind,observedAt:packet.observedAt,price:packet.price,evidenceBasis:packet.evidenceBasis,fakeSends:sent,text}));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("stale and future trade/indicative clocks cannot enqueue or send",async()=>{
  for(const make of [live,indicative])for(const clock of ["2026-10-15T13:20:00Z","2026-10-15T13:33:00Z"]){
    const root=fixture();try{
      const at="2026-10-15T13:32:00Z", now=Date.parse(at);
      await pollPriceWatch(root,"bad-clock",at,new AbortController().signal,async()=>({outcome:"observed",quotes:[make(clock)]}),cfg,true,()=>now);
      await publish(root,"bad-clock");expect(enqueueAfterPublication(root,"bad-clock",now,()=>[],"normal")).toEqual([]);
      expect(claimPricePreparation(root,{now,ownerPending:()=>false})).toBeUndefined();
    }finally{rmSync(root,{recursive:true,force:true});}
  }
});

test("invented first regular minute trades strictly below $24.10",()=>{
  const first=synthetic.rows.find(b=>Math.min(b.open,b.high,b.low,b.close)<24.10)!;
  expect(first.time).toBe("2026-10-15T13:30:00.000Z");expect(first.open).toBe(23.70);
  expect(new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Berlin",hour:"2-digit",minute:"2-digit"}).format(new Date(first.time))).toBe("15:30");
});

useTelegramOwner();
