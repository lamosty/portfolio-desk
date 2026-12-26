import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountFills, freshness, orderStatus, waitingStatus, putCollateral, previousUSClose, oddsFreshness, matchingCard, cardChoices, composeFirstPage, computeCoreAgreementCheck } from "../src/web/first-page";
import type { FirstPageInputs, OrderEvidence } from "../src/web/first-page";
import { composeWatchers, type WatchSources } from "../src/web/watchers";
import { generateDemoDataInChild as generateDemoData } from "./fixtures/demo-child";
import { readAgreements, writeAgreements } from "../src/agreements";
import { PROJECTION_FILE } from "../src/projection";
import type { Idea } from "../src/store";
import { economicTerms, normalizeDecision, digest } from "../src/price-watch-model";
import { orderIntentSchema } from "../src/idea-page-metadata";
const now="2026-10-22T16:10:00Z";
const intent={kind:"limit" as const,side:"buy" as const,price:100,currency:"USD",unit:"share" as const,validUntil:"2026-10-22",state:"open" as const,quantity:12,placeAfter:"10:00"};
const idea:Idea={id:"synthetic",createdAt:"2026-10-22T14:00:00Z",source:"interactive",symbol:"SYN",action:"buy",horizonDays:20,thesis:"Synthetic",direction:"long",entryMax:100,orderIntent:intent};
const evidence:OrderEvidence={asOf:"2026-10-22T16:09:00Z",rows:[]};
test("execution evidence outranks skip and expiry; duplicate IDs do not duplicate fills",()=>{
 const fill={execId:"one",symbol:"SYN",side:"BOT",quantity:5,currency:"USD",time:"2026-10-22T16:00:00Z"};
 expect(orderStatus(idea,{...evidence,rows:[fill,fill]},[],now)).toMatchObject({state:"part-bought",filledQuantity:5});
 const full={...fill,quantity:12};
 expect(orderStatus(idea,{...evidence,rows:[full]},[{symbol:"SYN",choice:"skipped",choiceAt:"2026-10-22T16:01:00Z"}],now)).toMatchObject({state:"bought",visible:true});
 expect(orderStatus(idea,{...evidence,rows:[full]},[],"2026-10-23T07:00:00Z").visible).toBe(false);
});
test("unknown sides, earlier fills and option executions never prove a share purchase",()=>{
 const rows=[{symbol:"SYN",side:"BUY",quantity:12,time:"2026-10-22T13:59:00Z"},{symbol:"SYN",side:"BUY",quantity:12,time:"2026-10-22T15:00:00Z",secType:"OPT"}];
 expect(orderStatus(idea,{...evidence,rows},[],now).state).toBe("to-do");
 expect(orderStatus({...idea,orderIntent:{...intent,side:"sell"}},{...evidence,rows:[{symbol:"SYN",side:"UNKNOWN",quantity:12,time:"2026-10-22T15:00:00Z"}]},[],now).state).toBe("to-do");
});
test("old account never prints To do or Bought; conditions never turn into To do",()=>{
 expect(orderStatus(idea,{...evidence,asOf:"2026-10-22T13:00:00Z"},[],now)).toMatchObject({state:"not-checked"});
 expect(orderStatus({...idea,entryCondition:"Results improve"},evidence,[],now)).toMatchObject({state:"waiting",text:"Waits: Results improve"});
 const filled={...evidence,asOf:"2026-10-22T13:00:00Z",rows:[{symbol:"SYN",side:"BUY",quantity:12,time:"2026-10-22T15:00:00Z"}]};
 expect(orderStatus(idea,filled,[],now).text).toContain("Not checked since");
});
test("New York order dates and Berlin grace days roll automatically",()=>{
 expect(orderStatus(idea,evidence,[],"2026-10-23T00:30:00Z").state).not.toBe("expired");
 expect(orderStatus(idea,evidence,[],"2026-10-23T08:00:00Z")).toMatchObject({state:"expired",visible:true});
 expect(orderStatus(idea,evidence,[],"2026-10-24T08:00:00Z").visible).toBe(false);
 expect(orderStatus({...idea,orderIntent:{...intent,state:"withdrawn"}},evidence,[],now).visible).toBe(false);
});
test("freshness handles extended sessions, US holidays, early closes, future timestamps and DST",()=>{
 expect(freshness("2026-10-22T16:00:00Z","account",now).state).toBe("fresh");
 expect(freshness("2026-10-22T15:59:59Z","account",now).state).toBe("old");
 expect(freshness("2026-10-23T16:00:00Z","account",now).state).toBe("missing");
 expect(freshness("2026-10-21T20:01:00Z","account","2026-10-22T07:00:00Z").state).toBe("fresh");
 expect(freshness("2026-10-21T19:59:00Z","account","2026-10-22T07:00:00Z").state).toBe("old");
 expect(previousUSClose("2026-11-27T19:00:00Z").at).toBe("2026-11-27T18:00:00.000Z");
 expect(previousUSClose("2026-10-27T21:00:00Z").at).toBe("2026-10-27T20:00:00.000Z");
 expect(previousUSClose("2026-11-26T20:00:00Z").date).toBe("2026-11-25");
});
test("questions retain queued taps, suppress resend on unreadable store, expire and leave",()=>{
 const q={id:"q",question:"Buy?",options:["Yes","No"],asked:"2026-10-21",by:"2026-10-22"};
 const ask={available:true,turns:[{id:"tap",words:"Yes",context:{page:"first",about:"Buy?",reference:"q"},created:Date.parse("2026-10-22T15:00:00Z"),state:"queued" as const,answer:null}]};
 expect(waitingStatus(q,ask,now).state).toBe("answered");
 expect(waitingStatus(q,{...ask,turns:ask.turns.map(t=>({...t,state:"failed" as const}))},now).state).toBe("answered");
 expect(waitingStatus(q,{available:false,turns:[]},now).state).toBe("unknown");
 expect(waitingStatus(q,ask,"2026-10-23T08:00:00Z")).toMatchObject({state:"expired",visible:true});
 expect(waitingStatus(q,ask,"2026-10-24T08:00:00Z").visible).toBe(false);
});
test("put collateral uses same reading FX, gross obligations and reports missing conversion",()=>{
 const snapshot={fetchedAt:now,netLiquidation:100000,baseCurrency:"EUR",fx:{USD:.9},totalCash:30000} as unknown as FirstPageInputs["accountSnapshot"];
 const account={asOf:now,baseCurrency:"EUR",cashPct:30,investedPct:70,navBase:100000,holdings:[{symbol:"SYN put",currency:"USD",quantity:-2,option:{underlying:"SYN",right:"P",strike:100,multiplier:100,expiry:"20261030"}}]} as FirstPageInputs["account"];
 expect(putCollateral(account,snapshot)).toMatchObject({behindPutsPct:18,freePct:12});
 expect(putCollateral(account,{...snapshot!,fx:{}}).behindPutsPct).toBeNull();
 expect(putCollateral(account,{...snapshot!,fetchedAt:"2026-10-21T20:00:00Z"}).behindPutsPct).toBeNull();
 // The account can arrive seconds before its own saved reading; the previous reading's rate serves.
 const before=(ms:number)=>new Date(Date.parse(now)-ms).toISOString();
 expect(putCollateral(account,{...snapshot!,fetchedAt:before(2*60_000)}).behindPutsPct).toBeCloseTo(18,10);
 expect(putCollateral(account,{...snapshot!,fetchedAt:before(20*60_000)}).behindPutsPct).toBeNull();
 expect(putCollateral(account,{...snapshot!,fetchedAt:before(-60_000)}).behindPutsPct).toBeNull();
});
test("real archive structure is matched, session and price limits hide odds",()=>{
 const card={status:"computed" as const,symbol:"SYN",timestamp:"2026-10-22T14:30:00Z",inputs:{position:{kind:"shares",quantity:12}},currentPrice:100};
 expect(matchingCard(idea,[card])).toBe(card);
 expect(oddsFreshness(card,102.9,now).state).toBe("fresh");
 expect(oddsFreshness(card,103.1,now).state).toBe("old");
 expect(oddsFreshness({...card,timestamp:"2026-10-19T14:30:00Z"},100,now).state).toBe("old");
});
test("quantity and time retire consent; absent optional fields preserve legacy canonical order bytes",()=>{
 const {quantity:_,placeAfter:__,...legacy}=intent;
 const first=normalizeDecision({...idea,orderIntent:legacy},undefined);
 const actual=economicTerms(first,first.createdAt), expected={...actual,orderIntent:{kind:"limit",side:"buy",price:100,currency:"USD",unit:"share",validUntil:"2026-10-22",state:"open"}};
 expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
 const agreed=normalizeDecision({...idea,id:"agreed",createdAt:"2026-10-22T14:02:00Z",orderIntent:legacy,ownerAgreement:{agreedAt:"2026-10-22T14:01:00Z",words:"Use those exact terms.",evidence:{kind:"telegram",reference:"synthetic",digest:digest("synthetic")}}},first,()=>{});
 for(const patch of [{quantity:12},{placeAfter:"10:00"}]){
  const changed=normalizeDecision({...idea,id:"changed",createdAt:"2026-10-22T15:00:00Z",orderIntent:{...legacy,...patch}},agreed);
  expect(changed.watchIdentity!.agreement).toBeUndefined();expect(changed.watchIdentity!.retired).toContain(agreed.watchIdentity!.agreement!.identity);
 }
 for(const patch of [{quantity:1.5},{quantity:0},{placeAfter:"24:00"},{placeAfter:"9:30"}])expect(orderIntentSchema.safeParse({...legacy,...patch}).success).toBe(false);
});

test("OCC contract matches exactly without borrowing another expiry or adjusted root",()=>{
 const optionIdea={...idea,legs:[{action:"sell" as const,right:"put" as const,strike:100,price:2}],expiry:"2026-10-30",orderIntent:{...intent,side:"sell" as const,quantity:1,unit:"option_premium_unit" as const}};
 const fill={symbol:"SYN   261030P00100000",secType:"OPT",side:"SLD",quantity:1,currency:"USD",time:"2026-10-22T15:00:00Z"};
 expect(orderStatus(optionIdea,{...evidence,rows:[fill]},[],now).state).toBe("sold");
 for(const symbol of ["SYN1261030P00100000","SYN   261106P00100000","SYN   261030C00100000","SYN  261030P00100000"])expect(orderStatus(optionIdea,{...evidence,rows:[{...fill,symbol}]},[],now).state).toBe("to-do");
});

test("untimed plan steps and results remain today and leave at the following Berlin midnight",async()=>{
 const {composeFirstPage}=await import('../src/web/first-page');
 const {mergeCalendar}=await import('../src/web/calendar');
 const calendar=mergeCalendar([{id:'today',title:'Today plan',date:'2026-10-22',condition:'Review',state:'next'}],[{symbol:'SYN',date:'2026-10-22',confirmed:true}],Date.parse(now));
 const inputs={book:null,chapters:[],plan:[],open:[],labels:[],levels:[],switches:[],ideas:[],openIdeas:{ideas:[]},cards:{cards:[],warnings:[]},account:null,accountSnapshot:null,standingPlans:[],scoreHistory:{},changes:{rows:[],warnings:[]},calendar,calendarEvidence:{checkedAt:'2026-10-22',through:'2026-12-31'},performance:null,market:null,prices:[],histories:{},names:{},ask:{available:true,turns:[]},observations:{observations:{},warnings:[]},levelState:null,levelStatus:null,priceWatch:{plans:[]},alarmDelivery:null,check:null,refresh:null,errors:[]} as FirstPageInputs;
 for(const at of [now,'2026-10-22T21:59:59Z'])expect(composeFirstPage(inputs,at).calendar.rows.filter(r=>r.title==='Today plan'||r.title==='SYN results')).toHaveLength(2);
 expect(composeFirstPage(inputs,'2026-10-22T22:00:00Z').calendar.rows.filter(r=>r.title==='Today plan'||r.title==='SYN results')).toHaveLength(0);
});

test("dated Flex conversion can price collateral without borrowing an unrelated live snapshot",()=>{
 const account={source:'flex_eod',asOf:'20261021',baseCurrency:'EUR',cashPct:30,investedPct:70,navBase:100000,holdings:[{symbol:'SYN put',currency:'USD',quantity:-2,option:{underlying:'SYN',right:'P',strike:100,multiplier:100,expiry:'20261030'}}]} as unknown as FirstPageInputs['account'];
 const statement={asOf:'20261021',baseCurrency:'EUR',positions:[{currency:'USD',fxRateToBase:.9}]} as unknown as FirstPageInputs['accountStatement'];
 expect(putCollateral(account,null,statement)).toMatchObject({behindPutsPct:18,freePct:12});
 expect(putCollateral(account,null,{...statement!,asOf:'20261020'}).behindPutsPct).toBeNull();
});

test("only the newest card for this structure can carry the owner's skip",()=>{
 const skipped={status:"computed" as const,symbol:"SYN",timestamp:"2026-10-22T14:30:00Z",inputs:{position:{kind:"shares",quantity:12}},ownerChoice:{choice:"skipped",choiceAt:"2026-10-22T15:00:00Z"}};
 const different={...skipped,timestamp:"2026-10-22T15:10:00Z",inputs:{position:{kind:"short_put",strike:100,expiration:"2026-10-30",contracts:1}}};
 expect(cardChoices({cards:{cards:[different],warnings:[]}},idea,now)).toEqual([]);
 expect(orderStatus(idea,evidence,cardChoices({cards:{cards:[skipped],warnings:[]}},idea,now),now).state).toBe("skipped");
 const newer={...skipped,timestamp:"2026-10-22T15:30:00Z",ownerChoice:undefined};
 expect(orderStatus(idea,evidence,cardChoices({cards:{cards:[skipped,newer],warnings:[]}},idea,now),now).state).toBe("to-do");
});

test("R7: agreement check fails past projection expiry, fails on displayed revision mismatch, and uses truthful agreements wording on Today and Watching", () => {
  const dir = mkdtempSync(join(tmpdir(), "r7-check-"));
  try {
    const builtAt = "2027-04-06T16:00:00.000Z";
    const out = generateDemoData(dir, new Date(builtAt));
    const ag = readAgreements(out);
    expect(ag.ok).toBe(true);
    if (!ag.ok) return;
    const rev = ag.data.revision;

    // Rewrite projection validUntil to builtAt + 2 minutes (still well inside the 30-min check age window).
    const projPath = join(out, PROJECTION_FILE);
    const projRaw = JSON.parse(readFileSync(projPath, "utf8"));
    projRaw.meta.validUntil = "2027-04-06T16:02:00.000Z";
    projRaw.meta.validUntilReason = "synthetic-boundary";
    writeFileSync(projPath, JSON.stringify(projRaw) + "\n", "utf8");

    const matching = { plan: rev, levels: rev, labels: rev };
    // 1 second before validUntil: fresh -> passes.
    const before = computeCoreAgreementCheck(out, Date.parse("2027-04-06T16:01:59.000Z"), "2027-04-06T16:01:59.000Z", matching);
    expect(before?.result).toBe("passed");

    // At validUntil (fresh: false, even though builtAt is only 2 minutes old): MUST fail!
    const atExpiry = computeCoreAgreementCheck(out, Date.parse("2027-04-06T16:02:00.000Z"), "2027-04-06T16:02:00.000Z", matching);
    expect(atExpiry?.result).toBe("failed");
    expect(atExpiry?.disagreements.some(d => d.id === "projection-expired")).toBe(true);

    // Displayed alarms / plan steps / labels from an older revision fail reconciliation against the current store.
    writeAgreements(out, s => ({
      ...s,
      plan: [...s.plan, { id: "r7-step", tag: "desk", title: "Synthetic check step", date: "2027-04-10", condition: "Review", state: "waiting" }],
    }), { expectedRevision: rev, actor: "test", op: "add", id: "plan:r7-step", source: "synthetic", now: "2027-04-06T16:01:00.000Z" });
    for (const stale of [
      { plan: rev, levels: rev + 1, labels: rev + 1 },
      { plan: rev + 1, levels: rev, labels: rev + 1 },
      { plan: rev + 1, levels: rev + 1, labels: rev },
    ]) {
      const mismatch = computeCoreAgreementCheck(out, Date.parse("2027-04-06T16:01:30.000Z"), "2027-04-06T16:01:30.000Z", stale);
      expect(mismatch?.result).toBe("failed");
      expect(mismatch?.disagreements.some(d => d.id.startsWith("displayed-revision:"))).toBe(true);
    }

    // Truthful wording on both Today and Watching.
    const inputs = {
      book: null, chapters: [], plan: [{ id: "p1", title: "Step", date: "2027-04-10", condition: "Check", state: "waiting" }],
      open: [], labels: [{ symbol: "AAA", label: "core", call: "Hold", sources: ["agreements.json"] }],
      levels: [{ symbol: "AAA", op: "below", level: 90, basis: "touch", note: "Watch" }], switches: [],
      ideas: [], openIdeas: { ideas: [] }, cards: { cards: [], warnings: [] }, account: null, accountSnapshot: null,
      standingPlans: [], scoreHistory: {}, changes: { rows: [], warnings: [] }, calendar: [],
      calendarEvidence: { checkedAt: "2027-04-06", through: "2027-12-31" }, performance: null, market: null,
      prices: [], histories: {}, names: {}, ask: { available: true, turns: [] }, observations: { observations: {}, warnings: [] },
      levelState: null, levelStatus: null, priceWatch: { plans: [] }, alarmDelivery: null,
      displayedRevisions: { plan: rev, levels: rev, labels: rev },
      check: before, refresh: null, errors: [],
    } as unknown as FirstPageInputs;
    const composed = composeFirstPage(inputs, "2027-04-06T16:01:59.000Z");
    expect(composed.agreement.text).toContain("Checked against your agreements and account");
    expect(composed.agreement.text).not.toContain("Book");
    expect(composed.planSteps[0]?.agreementsRevision).toBe(rev);
    expect(composed.lines[0]?.agreementsRevision).toBe(rev);

    const watchSources: WatchSources = {
      schedule: [{ key: "page-check", label: "Page check", cadence: "every 15 minutes", timing: { kind: "interval", timeZone: "Europe/Berlin", days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "23:59", everyMinutes: 15 } }],
      blackSwan: null, bandStatus: null, xFeed: null, broker: [], builders: null, switch2022: null, notes: [],
    };
    const watching = composeWatchers(watchSources, { levelStatus: null, levelState: null, refresh: null, check: before, bitcoin: null, readingAt: null, temperature: null }, Date.parse("2027-04-06T16:01:59.000Z"));
    expect(watching.rows[0]?.result).toBe("Checked against your agreements and account");

    // Pure composer also catches a displayed revision mismatch against check.agreementsRevision.
    const mismatchedPage = composeFirstPage({ ...inputs, displayedRevisions: { plan: rev - 1, levels: rev, labels: rev } }, "2027-04-06T16:01:59.000Z");
    expect(mismatchedPage.agreement.result).toBe("failed");
    expect(mismatchedPage.agreement.disagreements.some(d => d.id === "displayed-revision:plan")).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
