import { TAPE_ROWS } from "../../web/js/market-tape.js";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deskTimeZone, config } from "../config";
import { loadLabelsForRead, loadLevelsForRead, loadPlanSteps, loadSwitchesForRead } from "../store-readers";
import type { BookLabel, BookLevel, BookOpenQuestion, BookPlanStep, BookSourced, BookSwitchRow } from "../agreement-types";
import { AGREEMENTS_FILE, checkAgreementsReleaseGate, readAgreements } from "../agreements";
import { BOOK_STATE_FILE, readBookState } from "../book-state";
import { DESK_VIEW_FILE, readDeskView } from "../desk-view";
import { PROJECTION_FILE, isProjectionPaired, readProjection } from "../projection";
import { readWeeklyPage } from "../weekly-page";
import { bars, deskHistoryBars } from "../data/bars";
import { savedAccountReadings, readingFillInstant } from "../data/account-readings";
import { sessionClock, usRegularCloseMinute, settledUSSessionDate } from "../data/volume";
import { sessionInstant } from "../price-watch-model";
import { LEVEL_STATUS_MAX_AGE_MS, levelPriceMaxAge } from "../level-watch";
import { orderFillMeetsLowerBound } from "../order-fill-window";
import { liveBookPlanSteps, readIdeas, readNotes } from "../store";
import type { Idea } from "../store";
import { readBetCards, readLevelObservations, readSinceLastLook } from "../site-data";
import { composeWatchers, readWatchSources, watchGrace, type ScheduleRow, type WatchSources } from "./watchers";
import { scheduledRuns } from "./watch-schedule";
import { flexTrades, flexPositions } from "../data/flex";
import { withCachedData } from "../data/access";
import { companyFor } from "../data/sec";
import { issuerName, marketName } from "../market-names";
export { issuerName, marketName } from "../market-names";
import { alarmDeliverySummary } from "../price-delivery";
import { readJournal } from "../idea-journal";
import { savedPriceWatch } from "../price-watch";
import { standingPlans } from "../standing-plans";
import { standingPlanScores } from "../calc/standing-plans";
import { bandLineName } from "../btc-band-notice";
import { savedCardOdds } from "../calc/bet-card";
import { defaultReturnStart, portfolioPerformance, statementEuroRates } from "./returns";
import { calendarEvidence, mergeCalendar } from "./calendar";
import { siteResults } from "./pages-data";
import { marketClock } from "./snapshot";
import type * as Desk from "../tools";
import { watcherRows, type SitePrice } from "./prices";
import { savedSessionCloses } from "./closing-prices";
import type { AskTurn } from "./ask-store";
import { putCollateral } from "../put-collateral";
export { putCollateral, FX_READING_MAX_MS } from "../put-collateral";

type Tools = typeof Desk;
type Account = Awaited<ReturnType<Tools["account"]>>;
type ExtendedIdea = Idea;
export type PlanStep = BookPlanStep & { ideaId?: string; cashMaxPct?: number };
export type OpenQuestion = BookOpenQuestion & { asked?: string; by?: string; symbol?: string };
export type FirstPageError = {block:string;text:string};
export type FirstPageCheck = {
  checkedAt: string;
  result: "passed" | "failed" | "error";
  disagreements: {id:string; message:string; rowId?:string}[];
  agreementsRevision?: number;
};
export type DisplayedAgreementsRevisions = {
  plan?: number;
  levels?: number;
  labels?: number;
};
export type FirstPageBook = {
  first: { path: string; title: string; updated: string; now: string }[];
  chapters: { path: string; title: string; updated: string }[];
  archived?: boolean;
  archiveNote?: string;
};
export type FirstPageInputs = {
  book: FirstPageBook | null;
  chapters: {path:string; now:string; nowLine?:number; updated:string; title:string}[];
  plan: PlanStep[]; open: OpenQuestion[]; labels: BookSourced<BookLabel>[];
  levels: BookLevel[]; switches: BookSwitchRow[];
  ideas: ExtendedIdea[]; openIdeas: {ideas:{id:string; decision?:ExtendedIdea}[]};
  cards: ReturnType<typeof readBetCards>; account: Account | null;
  accountSnapshot: ReturnType<typeof savedAccountReadings>[number] | null;
  accountStatement?: ReturnType<typeof flexPositions>;
  standingPlans: ReturnType<typeof standingPlans>;
  scoreHistory: Record<string, {date:string;score:number}[]>;
  changes: ReturnType<typeof readSinceLastLook>; calendar: ReturnType<typeof mergeCalendar>;
  calendarEvidence: ReturnType<typeof calendarEvidence>;
  performance: ReturnType<typeof portfolioPerformance> | null;
  market: Awaited<ReturnType<Tools["market"]>> | null;
  prices: SitePrice[]; histories: Record<string,{date:string;close:number}[]>;
  /** The broker's own closing rates, in dollars per euro. */
  euroCloses?: {date:string;close:number}[];
  names: Record<string,string>; ask: {available:boolean; turns:AskTurn[]};
  observations: ReturnType<typeof readLevelObservations>;
  levelState: Record<string,unknown> | null; levelStatus: Record<string,unknown> | null;
  priceWatch: {plans: {decision:ExtendedIdea; [key:string]:unknown}[]};
  alarmDelivery: unknown; check: FirstPageCheck | null;
  displayedRevisions?: DisplayedAgreementsRevisions;
  refresh: {checkedAt:string;status:string;readingAt?:string} | null;
  /** Every watcher's saved state, for "Watching for you". */
  watchSources?: WatchSources | null;
  bitcoinReading?: SupplementalReading|null;
  orderEvidence?: OrderEvidence; choiceWords?: Record<string,string>;
  errors: (string|FirstPageError)[];
};
export type FreshnessRule = number | "account" | "price" | "delayed" | "futures" | "line" | "crypto-line" | "closes" | "returns" | "breadth" | "score" | "book" | "calendar" | "agreement" | "record";
export type Freshness = {state:"fresh"|"old"|"missing"; asOf:string|null; text:string; freshUntil?:string|null};
const instant = (n: Date | string | number) => n instanceof Date ? n.getTime() : typeof n === "number" ? n : Date.parse(n);
const isoDay = (s:string) => s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
const pageFormats = new Map<string, Intl.DateTimeFormat>();
function pageFormat(zone: string, time = false) {
  const key = `${time ? "time" : "day"}:${zone}`;
  let format = pageFormats.get(key);
  if (!format) {
    format = time ? new Intl.DateTimeFormat("en-GB",{timeZone:zone,hour:"2-digit",minute:"2-digit",hourCycle:"h23"})
      : new Intl.DateTimeFormat("sv-SE",{timeZone:zone});
    pageFormats.set(key, format);
  }
  return format;
}
export const dayAt = (now: Date|string|number, zone=deskTimeZone()) => pageFormat(zone).format(instant(now));
const addDay = (d:string,n:number) => new Date(Date.parse(d)+n*864e5).toISOString().slice(0,10);
export const timeAt = (at:string|number, zone=deskTimeZone()) => pageFormat(zone, true).format(instant(at));
const dateFormat = new Intl.DateTimeFormat("en-GB",{timeZone:"UTC",day:"numeric",month:"short"});
export const dateText = (s:string) => dateFormat.format(Date.parse(isoDay(s)));
const stamp = (s:string) => /^\d{4}-\d{2}-\d{2}$/.test(s) ? dateText(s) : `${dateText(dayAt(s))} ${timeAt(s)}`;
/** Midnight of a civil date, rather than 24 hours after the preceding midnight. */
function dayStart(date:string,zone=deskTimeZone()) {
  let at=Date.parse(`${date}T12:00:00Z`);
  for(let n=0;n<3;n++) {
    const [hour,minute]=timeAt(at,zone).split(":").map(Number);
    at+=Date.parse(date)-Date.parse(dayAt(at,zone))-(hour!*60+minute!)*60_000;
  }
  return at;
}
/** The first US regular open (09:30 New York) after an instant. */
function nextUSOpen(at:number) {
  let day=dayAt(at,"America/New_York");
  for(let n=0;n<10;n++,day=addDay(day,1))if(usRegularCloseMinute(day)!==undefined&&sessionInstant(day,570)>at)return sessionInstant(day,570);
  return at+864e5;
}
/** When a level notice's price crossed. Notices saved before they carried a time name it in their text as
 * "(HH:MM <city>", the city part of the desk's zone id; a close confirmation without either is that session's close. */
function noticeAt(n:Record<string,unknown>):number|null {
  if(typeof n.at==="string"&&Number.isFinite(Date.parse(n.at)))return Date.parse(n.at);
  if(typeof n.day!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(n.day))return null;
  const city=deskTimeZone().split("/").pop()!.replaceAll("_"," ").replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const clock=typeof n.text==="string"?new RegExp(`\\((\\d{2}):(\\d{2}) ${city}`).exec(n.text):null;
  if(clock)return dayStart(n.day)+(Number(clock[1])*60+Number(clock[2]))*60_000;
  return n.kind==="confirmed"?sessionInstant(n.day,usRegularCloseMinute(n.day)??960):null;
}
/** Short enough for the alarm row's state cell: "Hit today 20:05", "Hit Thu 20:05", "Hit at the close". */
function hitText(n:Record<string,unknown>,at:number,today:string) {
  const day=dayAt(at),weekday=new Intl.DateTimeFormat("en-GB",{timeZone:deskTimeZone(),weekday:"short"}).format(at);
  return n.kind==="confirmed"?(day===today?"Hit at the close":`Hit, ${weekday} close`):`Hit ${day===today?"today":weekday} ${timeAt(at)}`;
}
const earliestFuture = (now:number,values:(string|number|null|undefined)[]) => {
  const times=values.map(v=>typeof v==="string"?Date.parse(v):v).filter((v):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>=now);
  return times.length?new Date(Math.min(...times)).toISOString():undefined;
};
const positive = (n:unknown):n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const num = (n:unknown):n is number => typeof n === "number" && Number.isFinite(n);
const object = (n:unknown):Record<string,unknown> => n && typeof n === "object" ? n as Record<string,unknown> : {};
const arr = (n:unknown):Record<string,unknown>[] => Array.isArray(n) ? n.map(object) : [];

/** Previous completed regular US close, including holidays, early closes and DST. */
export function previousUSClose(now:Date|string|number) {
  const ms=instant(now), clock=sessionClock(new Date(ms).toISOString());
  for(let n=0;n<370;n++) {const d=addDay(clock.date,-n), close=usRegularCloseMinute(d); if(close!==undefined) {const at=sessionInstant(d,close); if(at<=ms)return {date:d,at:new Date(at).toISOString()};}}
  throw new Error("US session calendar unavailable.");
}
export function inUSSession(now:Date|string|number) {
  const c=sessionClock(new Date(instant(now)).toISOString());
  return usRegularCloseMinute(c.date)!==undefined && c.minute>=240 && c.minute<(usRegularCloseMinute(c.date)===780?1020:1200);
}
export function sessionsBetween(from:string,to:string) {
  let count=0; for(let d=addDay(from,1);d<=to;d=addDay(d,1)) if(usRegularCloseMinute(d)!==undefined)count++;
  return count;
}
export const FRESHNESS_MAXIMUMS = {account:600_000,price:90_000,delayed:1_800_000,futures:1_200_000,line:300_000,"crypto-line":300_000,score:2*864e5,book:7*864e5,calendar:14*864e5,agreement:1_800_000} as const;
/** Next change under the same rule, with no new observation. */
function freshnessDeadline(asOf:string,rule:FreshnessRule,ms:number):string|null|undefined {
  if(rule==="record")return null;
  const dated=rule==="closes"||rule==="returns"||rule==="breadth";
  const sessionBound=rule==="account"||rule==="line"||rule==="price"||rule==="delayed";
  const maximum=typeof rule==="number"?rule:FRESHNESS_MAXIMUMS[rule as keyof typeof FRESHNESS_MAXIMUMS];
  const expires=Date.parse(asOf)+maximum;
  if(!dated&&!sessionBound)return Number.isFinite(expires)?new Date(expires).toISOString():undefined;
  const today=dayAt(ms,"America/New_York");
  for(let n=0;n<370;n++) {
    const date=addDay(today,n),close=usRegularCloseMinute(date);
    if(close===undefined)continue;
    // The shared settled-session helper publishes at 17:00 NY, including half days.
    if(dated) {
      const settled=sessionInstant(date,1020);
      if(date>asOf.slice(0,10)&&settled>ms)return new Date(settled).toISOString();
    } else {
      const start=sessionInstant(date,240),end=sessionInstant(date,close===780?1020:1200);
      const deadline=Math.max(start,expires);
      if(deadline>=ms&&deadline<end)return new Date(deadline).toISOString();
    }
  }
}
/** Shared dated presentation; timestamps in the future never certify freshness. */
export function freshness(asOf:string|null|undefined,rule:FreshnessRule,now:Date|string|number):Freshness {
  if(!asOf)return {state:"missing",asOf:null,text:"Not read yet"};
  asOf=isoDay(asOf); const ms=instant(now), at=Date.parse(asOf), close=previousUSClose(ms);
  if(!Number.isFinite(at)||at>ms+5000)return {state:"missing",asOf,text:"Reading time unavailable"};
  const daily=/^\d{4}-\d{2}-\d{2}$/.test(asOf);
  let fresh:boolean;
  if(rule==="record")fresh=true;
  else if(rule==="closes"||rule==="returns"||rule==="breadth")fresh=asOf.slice(0,10)>=settledUSSessionDate(new Date(ms).toISOString());
  else if((rule==="account"||rule==="line"||rule==="price"||rule==="delayed")&&!inUSSession(ms))fresh=daily?asOf>=close.date:at>=Date.parse(close.at);
  else {const maximum=typeof rule==="number"?rule:FRESHNESS_MAXIMUMS[rule as keyof typeof FRESHNESS_MAXIMUMS]; fresh=Number.isFinite(maximum)&&ms-at<=maximum;}
  return {state:fresh?"fresh":"old",asOf,text:`${fresh?"as of":"from"} ${stamp(asOf)}`,...(fresh?{freshUntil:freshnessDeadline(asOf,rule,ms)}:{})};
}
export type OrderFill = {symbol:string; side:string; quantity:number; time?:string; date?:string; execId?:string; secType?:string; currency?:string; option?:{underlying?:string;right?:string;strike?:number;expiry?:string}};
export type OrderChoice = {symbol:string; choice:string; choiceAt:string; words?:string};
export type OrderStatus = {state:"bought"|"sold"|"part-bought"|"part-sold"|"skipped"|"expired"|"to-do"|"not-checked"|"waiting"|"withdrawn"; text:string; visible:boolean; filledQuantity:number; at:string|null; words?:string};
export type OrderEvidence = {rows:OrderFill[]; asOf:string|null; planDate?:string};
/** Only a complete standard OCC contract identifies an option execution. */
export function optionFillIdentity(fill:OrderFill) {
  if(fill.option) return {...fill.option, underlying:fill.option.underlying??fill.symbol};
  if(fill.secType!=="OPT")return undefined;
  const match=fill.symbol.match(/^([A-Z][A-Z0-9.]{0,5} {0,5})(\d{6})([CP])(\d{8})$/);
  if(!match)return undefined;
  const root=match[1]!,underlying=root.trim(),suffix=match[2]!;
  if(root!==underlying && root!==underlying.padEnd(6," "))return undefined;
  const expiry=`20${suffix.slice(0,2)}-${suffix.slice(2,4)}-${suffix.slice(4,6)}`,strike=Number(match[4])/1000;
  if(!positive(strike)||!Number.isFinite(Date.parse(expiry))||new Date(expiry).toISOString().slice(0,10)!==expiry)return undefined;
  return {underlying,expiry,strike,right:match[3]!};
}
export function intentAt(idea:ExtendedIdea) { return idea.watchIdentity?.anchorAt??idea.createdAt; }
/** A market touch and an owner saying bought are deliberately not execution evidence. */
export function orderStatus(idea:ExtendedIdea,fills:OrderEvidence,choices:OrderChoice[],now:Date|string|number):OrderStatus {
  const ms=instant(now), today=dayAt(ms), ny=dayAt(ms,"America/New_York"), intent=idea.orderIntent;
  const base={visible:true,filledQuantity:0,at:null as string|null};
  if(!intent||intent.state==="withdrawn")return {...base,state:"withdrawn",text:"Withdrawn",visible:false};
  const matching=fills.rows.filter(f=> {
    const contract=optionFillIdentity(f), symbol=contract?.underlying??f.symbol;
    const side=["BUY","BOT"].includes(f.side.toUpperCase())?"buy":["SELL","SLD"].includes(f.side.toUpperCase())?"sell":null;
    if(symbol!==idea.symbol||side!==intent.side)return false;
    if(intent.currency!==f.currency && f.currency)return false;
    if(!!idea.legs?.length) {
      const leg=idea.legs?.[0]; if(idea.legs?.length!==1||!contract||contract.strike!==leg?.strike||isoDay(contract.expiry??"")!==idea.expiry||contract.right?.toLowerCase().slice(0,1)!==leg?.right?.toLowerCase().slice(0,1))return false;
    } else if(f.option||f.secType==="OPT")return false;
    const at=f.time?readingFillInstant({time:f.time}):null;
    return orderFillMeetsLowerBound(idea,{at,date:f.date})
      && (at ? Date.parse(at)<=ms : !!f.date&&isoDay(f.date)<=ny);
  });
  const seen=new Set<string>(); let total=0; const times:string[]=[];
  for(const f of matching) {if(f.execId&&seen.has(f.execId))continue;if(f.execId)seen.add(f.execId);total+=Math.abs(f.quantity); times.push((f.time?readingFillInstant({time:f.time}):null)??isoDay(f.date!));}
  const at=times.sort().at(-1)??null, accountFresh=freshness(fills.asOf,"account",ms);
  const complete=positive(intent.quantity)&&total>=intent.quantity;
  if(complete) {const side=intent.side==="buy"?"bought":"sold", visible=!!at&&dayAt(at)===today; return {...base,state:side,text:accountFresh.state==="fresh"?(side==="bought"?"Bought":"Sold"):`Not checked since ${fills.asOf?stamp(isoDay(fills.asOf)):"the last reading"} · broker not connected`,visible,filledQuantity:total,at};}
  const choice=choices.filter(c=>c.symbol===idea.symbol&&c.choice==="skipped"&&Date.parse(c.choiceAt)>=Date.parse(intentAt(idea))&&Date.parse(c.choiceAt)<=ms).sort((a,b)=>b.choiceAt.localeCompare(a.choiceAt))[0];
  if(choice)return {...base,state:"skipped",text:"Skipped",at:choice.choiceAt,words:choice.words};
  const end=[intent.validUntil||idea.fillBy,fills.planDate].filter((d):d is string=>!!d).sort()[0];
  if(end&&ny>end)return {...base,state:"expired",text:"Expired",visible:today<=addDay(end,1),at:end,filledQuantity:total};
  if(idea.entryNotBefore&&ny<idea.entryNotBefore||idea.entryCondition&&!(idea.entryConditionConfirmed&&idea.entryConditionConfirmedAt))return {...base,state:"waiting",text:`Waits: ${idea.entryCondition??idea.entryNotBefore}`,filledQuantity:total};
  if(accountFresh.state!=="fresh")return {...base,state:"not-checked",text:fills.asOf?`Not checked since ${stamp(isoDay(fills.asOf))} · broker not connected`:"Account not read yet",filledQuantity:total};
  if(total>0) return {...base,state:intent.side==="buy"?"part-bought":"part-sold",text:`Part ${intent.side==="buy"?"bought":"sold"} ${total} of ${intent.quantity??"quantity not set"}`,filledQuantity:total,at};
  return {...base,state:"to-do",text:"To do"};
}
export function planStepStatus(step:PlanStep,idea:ExtendedIdea|undefined,fills:OrderEvidence,choices:OrderChoice[],now:Date|string|number) {
  if(idea)return orderStatus(idea,{...fills,planDate:step.date},choices,now);
  return {state:step.date<dayAt(now,"America/New_York")?"expired":step.state,text:step.date<dayAt(now,"America/New_York")?"Expired":step.state,visible:true};
}
export function accountFills(account:Account|null):OrderEvidence {
  if(!account)return {rows:[],asOf:null};
  // Saved fills supersede the overlapping statement interval; IDs deduplicate the live day.
  const live=[...(account.recentTradesLastLive?.trades??[]),...account.fillsToday];
  const through=account.recentTradesEod?.trades.map(t=>isoDay(t.date)).sort().at(-1)??"";
  return {asOf:account.asOf,rows:[...(account.recentTradesEod?.trades??[]),...live.filter(f=>{const at=readingFillInstant(f);return !at||dayAt(at,"America/New_York")>through;})]};
}
export function waitingStatus(item:OpenQuestion,ask:FirstPageInputs["ask"],now:Date|string|number) {
  const today=dayAt(now), expired=!!item.by&&item.by<today;
  const tap=ask.turns.filter(t=>t.context.reference===item.id&&t.created<=instant(now)).sort((a,b)=>b.created-a.created)[0];
  return {state:expired?"expired":!ask.available?"unknown":tap?"answered":"open",visible:!expired||today<=addDay(item.by!,1),
    text:expired?"Expired":!ask.available?"Answer state unknown":tap?`Answered ${timeAt(tap.created)} · ${tap.words} · waiting for the desk`:"Waiting on you",answer:tap?.words??null,answeredAt:tap?new Date(tap.created).toISOString():null};
}
/** Dates that can change an order's displayed words or membership without new data. */
export function orderStateUntil(idea:ExtendedIdea,status:OrderStatus,accountAge:Freshness,now:Date|string|number,planDate?:string,placeAt?:string|null) {
  const ms=instant(now),today=dayAt(ms),ny=dayAt(ms,"America/New_York");
  const end=[idea.orderIntent?.validUntil||idea.fillBy,planDate].filter((s):s is string=>!!s).sort()[0];
  // Terminal rows use stateUntil only for removal, independently of account age.
  if(status.state==="skipped"||status.state==="withdrawn")return undefined;
  if(status.state==="expired")return end?earliestFuture(ms,[dayStart(addDay(end,2))]):undefined;
  const filled=status.state==="bought"||status.state==="sold";
  return earliestFuture(ms,[accountAge.state==="fresh"?accountAge.freshUntil:null,
    filled?dayStart(addDay(today,1)):null,
    end&&!filled?(end>=ny?dayStart(addDay(end,1),"America/New_York"):dayStart(addDay(end,2))):null,
    !filled&&idea.entryNotBefore&&idea.entryNotBefore>ny?dayStart(idea.entryNotBefore,"America/New_York"):null,!filled?placeAt:null]);
}
export function cardChoices(inputs:Pick<FirstPageInputs,"cards"> & {choiceWords?:Record<string,string>},idea?:Idea,now?:Date|string|number):OrderChoice[] {
  const eligible=inputs.cards.cards.filter(c=>now===undefined||Date.parse(c.timestamp)<=instant(now));
  const linked=idea?matchingCard(idea,eligible):undefined;
  return (idea?(linked?[linked]:[]):eligible).flatMap(c=>{const choice=object(c.ownerChoice);return typeof choice.choice==="string"&&typeof choice.choiceAt==="string"?[{symbol:c.symbol,choice:choice.choice,choiceAt:choice.choiceAt,words:inputs.choiceWords?.[String(choice.noteFile)]}]:[];});
}
export function matchingCard(idea:ExtendedIdea,cards:FirstPageInputs["cards"]["cards"]) {
  return cards.filter(c=>{
    if(c.symbol!==idea.symbol||Date.parse(c.timestamp)<Date.parse(intentAt(idea)))return false;
    const p=object(object(c.inputs).position), leg=idea.legs?.[0];
    if(!leg)return p.kind==="shares";
    return idea.legs?.length===1&&p.kind===`${leg.action==="sell"?"short":"long"}_${leg.right}`&&p.strike===leg.strike&&p.expiration===idea.expiry;
  }).sort((a,b)=>b.timestamp.localeCompare(a.timestamp))[0];
}
export function oddsFreshness(card:FirstPageInputs["cards"]["cards"][number]|undefined,price:number|undefined,now:Date|string|number):Freshness {
  if(!card)return {state:"missing",asOf:null,text:"Fresh odds not available; ask for odds"};
  const spot=num(card.currentPrice)?card.currentPrice:undefined;
  const age=sessionsBetween(dayAt(card.timestamp,"America/New_York"),dayAt(now,"America/New_York"));
  const fresh=Date.parse(card.timestamp)<=instant(now)&&age<=2&&positive(price)&&positive(spot)&&Math.abs(price/spot-1)<=0.03;
  let freshUntil:string|undefined;
  if(fresh)for(let n=1;n<370;n++) {
    const date=addDay(dayAt(now,"America/New_York"),n);
    if(sessionsBetween(dayAt(card.timestamp,"America/New_York"),date)>2){freshUntil=new Date(dayStart(date,"America/New_York")).toISOString();break;}
  }
  return {state:fresh?"fresh":"old",asOf:card.timestamp,text:fresh?`odds ${stamp(card.timestamp)}`:`Odds from ${dateText(dayAt(card.timestamp))} are out of date; ask for fresh odds`,...(fresh?{freshUntil}:{})};
}
function composeOdds(idea:ExtendedIdea,inputs:FirstPageInputs,now:number) {
  const card=matchingCard(idea,inputs.cards.cards.filter(c=>Date.parse(c.timestamp)<=now)), price=inputs.prices.find(p=>p.symbol===idea.symbol)?.price??inputs.histories[idea.symbol]?.at(-1)?.close;
  const age=oddsFreshness(card,price,now), scenario=arr(card?.scenarios), target=scenario.find(s=>s.label==="target"), exit=scenario.find(s=>s.label==="exit"), market=object(card?.marketOdds);
  const odds=savedCardOdds(card?.direction,market), available=age.state==="fresh"&&!!target&&!!exit&&num(odds.target)&&num(odds.exit);
  const targetOdds=available?odds.target as number:null, exitOdds=available?odds.exit as number:null;
  return {available,asOf:card?.timestamp??null,freshness:age,text:age.text,
    // A down card (a position that gains when the price falls) gives the odds of ending below its target and above its exit.
    ...(odds.down?{direction:"down" as const,belowTargetPct:targetOdds,aboveExitPct:exitOdds}:{aboveTargetPct:targetOdds,belowExitPct:exitOdds}),
    target:available?target!.price as number:null,exit:available?exit!.price as number:null,
    targetPnlPct:available?object(target!.proposed).pnlPctNav as number:null,exitPnlPct:available?object(exit!.proposed).pnlPctNav as number:null,
    combinedTargetPct:available&&num(object(target!.combined).pnlPctNav)?object(target!.combined).pnlPctNav as number:null,
    combinedExitPct:available&&num(object(exit!.combined).pnlPctNav)?object(exit!.combined).pnlPctNav as number:null,
    lean:card?.lean?object(card.lean) as {action:string;reason:string}:null};
}
/** The one euro–dollar reading the page shows, for Today's return and the tape: the newest of today's
 * quote, saved quotes and dated closes. On the same day a timed quote beats a dated close. Yesterday's
 * rate is the broker's own closing rate first, then the quote's dated previous close, then a saved close. */
export function euroRate(inputs:Pick<FirstPageInputs,"prices"|"histories"|"euroCloses">,now:Date|string|number) {
  const ms=instant(now), today=dayAt(ms,"America/New_York"), previousDate=previousUSClose(sessionInstant(today,0)).date;
  const timed=(at:string)=>!/^\d{4}-\d{2}-\d{2}$/.test(at);
  const newest=inputs.prices.filter(p=>(p.symbol==="EURUSD=X"||p.symbol==="EURUSD")&&p.currency==="USD"&&positive(p.price)&&Number.isFinite(Date.parse(p.at))&&Date.parse(p.at)<=ms)
    .map(p=>({quote:p,day:p.quoteDay??(timed(p.at)?dayAt(p.at,"America/New_York"):p.at)}))
    .sort((a,b)=>b.day.localeCompare(a.day)||Number(timed(b.quote.at))-Number(timed(a.quote.at))||Date.parse(b.quote.at)-Date.parse(a.quote.at))[0];
  if(!newest)return null;
  const {quote,day}=newest, isToday=day===today;
  const closeOn=(rows:{date:string;close:number}[]|undefined)=>rows?.find(p=>p.date===previousDate&&positive(p.close))?.close;
  const prior=closeOn(inputs.euroCloses)??(quote.previousCloseDate===previousDate&&positive(quote.previousClose)?quote.previousClose:undefined)
    ??closeOn(inputs.histories["EURUSD=X"])??closeOn(inputs.histories.EURUSD);
  // Before today's first reading the last known rate stands for both ends: the euro's move today is not counted.
  return {quote,day,today:isToday,current:quote.price,asOf:quote.at,previous:isToday?prior??null:quote.price,previousDate:isToday?previousDate:day};
}
const markDay=(at:string|null|undefined)=>!at?null:/^\d{4}-\d{2}-\d{2}$/.test(at)?at:Number.isFinite(Date.parse(at))?dayAt(at,"America/New_York"):null;
const priceFreshness=(p:SitePrice|undefined,now:number)=>freshness(p?.at,p?.sessionClose?"closes":p?.label==="Delayed"?"delayed":"price",now);
type TodayInputs = Pick<FirstPageInputs, "prices" | "histories" | "names" | "euroCloses"> & {
  account: { asOf: string; baseCurrency: string; cashPct?: number; cashPctByCurrency?: Record<string, number>; markAsOf?: string; holdings: {
    symbol: string; currency: string; weightPct: number | null; last?: number; markAsOf?: string; dailyHistory?: unknown;
    option?: { underlying: string };
  }[] } | null;
};
/** A holding's move today: its current quote from today, else the broker's own mark today against the
 * holding's dated previous close. Shared by Today's return and the holdings table.
 * After today's US regular close the day runs close to close, as on the broker's daily statement: what
 * trades later belongs to tomorrow's move. A US holding then takes today's settled saved close, else the
 * regular-session close read after the bell. A move that still counts later prices (a US holding before
 * either close is saved, a European fund at the broker's evening mark) carries afterClose, so the page
 * can say so instead of passing an after-hours figure off as the close. */
export function holdingToday(h:NonNullable<TodayInputs["account"]>["holdings"][number],inputs:Pick<TodayInputs,"prices"|"account">&Partial<Pick<TodayInputs,"histories">>,now:Date|string|number) {
  if(h.option)return null;
  const ms=instant(now),today=dayAt(ms,"America/New_York"),previousDate=previousUSClose(sessionInstant(today,0)).date;
  const p=inputs.prices.find(p=>p.symbol===h.symbol&&p.currency===h.currency),age=priceFreshness(p,ms);
  const clock=sessionClock(new Date(ms).toISOString()),closeMinute=usRegularCloseMinute(today);
  const closed=closeMinute!==undefined&&clock.date===today&&clock.minute>=closeMinute;
  if(closed&&h.currency==="USD") {
    const rows=inputs.histories?.[h.symbol]??[],last=rows.at(-1),prior=rows.findLast(b=>b.date<today);
    if(last?.date===today&&prior?.date===previousDate&&positive(last.close)&&positive(prior.close)) {
      const at=new Date(sessionInstant(today,closeMinute)).toISOString();
      return {pct:(last.close/prior.close-1)*100,price:last.close,at,freshness:freshness(at,"closes",ms)};
    }
    if(p?.sessionClose===today&&age.state==="fresh"&&num(p.changePct))return {pct:p.changePct,price:p.price,at:p.at,freshness:age};
  }
  const move=(()=>{
    if(p&&age.state==="fresh"&&num(p.changePct)&&(p.quoteDay??dayAt(p.at,"America/New_York"))===today&&(!p.previousCloseDate||p.previousCloseDate===previousDate))
      return {pct:p.changePct,price:p.price,at:p.at,freshness:age};
    const close=object(object((h as {dailyHistory?:unknown}).dailyHistory).closingPrice), markAt=h.markAsOf??inputs.account?.markAsOf??null;
    return markDay(markAt)===today&&positive(h.last)&&positive(close.price)&&close.currency===h.currency&&typeof close.date==="string"&&close.date>=previousDate&&close.date<today
      ?{pct:(h.last/close.price-1)*100,price:h.last,at:markAt!,freshness:freshness(inputs.account?.asOf,"account",ms)}:null;
  })();
  return move&&closed?{...move,afterClose:true as const}:move;
}
const andList=(named:string[])=>named.length>1?`${named.slice(0,-1).join(", ")} and ${named.at(-1)}`:named[0]!;
/** The Book's Now paragraph sits on one heading line: its bold lead sentence when it has one,
 * otherwise the paragraph, as plain text without markdown marks or link targets. */
export function bookHeadline(line:string|null) {
  if(!line)return null;
  const text=(/^\*\*(.+?)\*\*/.exec(line)?.[1]??line).replace(/\[([^\]]+)\]\([^)]*\)/g,"$1").replace(/\*\*|__|`/g,"").replace(/\*([^*\s][^*]*)\*/g,"$1").trim();
  return text||null;
}
// Holdings without a price today are counted at yesterday's price while together they stay this small.
const LEFT_OUT_MAX_PCT=5;
/** Intraday EUR factors use dated USD-per-EUR observations, matching dailyReturns. A holding without a
 * current quote today takes the broker's own mark against its dated previous close.
 * The weights are today's, so each line's value at yesterday's close is its weight divided by its
 * factor, and the day is 100 over their sum. Adding weight × move instead overstates a day on which
 * the holdings moved apart (about 0.05 point on a 5% day), and cash in dollars moves with the euro
 * whatever the account's base. Whatever the weights leave out of 100 is counted as unchanged. */
export function todayReturn(inputs:TodayInputs,now:Date|string|number) {
  const ms=instant(now),today=dayAt(ms,"America/New_York"),accountAge=freshness(inputs.account?.asOf,"account",ms);
  const previousDate=previousUSClose(sessionInstant(today,0)).date;
  const rate=euroRate(inputs,ms);
  const fxAge=freshness(rate?.asOf,rate?.quote.label==="Delayed"?1_800_000:90_000,ms);
  const fxReason=!rate?"The euro–dollar rate is unavailable.":!positive(rate.previous)?`The euro–dollar close for ${dateText(previousDate)} is unavailable.`:null;
  const fx=rate&&positive(rate.previous)?{symbol:rate.quote.symbol,current:rate.current,asOf:rate.asOf,previous:rate.previous,previousDate:rate.previousDate,today:rate.today}:null;
  const oldRate=fx&&!fx.today?`Euro rate from ${dateText(fx.previousDate)}; today's move in the euro is not counted yet.`:null, notes:string[]=[];
  const commonReason=accountAge.state!=="fresh"?(!inputs.account?"Account not read yet.":`Today's return needs a fresh account reading (${accountAge.text}).`):fxReason;
  const priceAges:Freshness[]=[];
  const quoteMove=(symbol:string,currency:string)=>{
    const p=inputs.prices.find(p=>p.symbol===symbol&&p.currency===currency),age=priceFreshness(p,ms);
    if(!p||age.state!=="fresh"||!num(p.changePct)||(p.quoteDay??dayAt(p.at,"America/New_York"))!==today||p.previousCloseDate&&p.previousCloseDate!==previousDate)return null;
    return {pct:p.changePct,age};
  };
  let portfolioPct:number|null=0,portfolioReason:string|null=commonReason;
  if(!commonReason&&inputs.account&&fx) {
    if(!["EUR","USD"].includes(inputs.account.baseCurrency))portfolioReason="Today's account currency cannot be converted to euros.";
    const leftOut:{symbol:string;option:boolean;weight:number}[]=[], afterClose:{symbol:string;weight:number}[]=[], dollar=fx.previous/fx.current;
    let nowPct=0,startPct=0;
    const line=(weight:number,factor:number)=>{nowPct+=weight;startPct+=weight/factor;};
    for(const h of inputs.account.holdings) {
      if(h.weightPct===null){portfolioReason??="A holding's portfolio weight is unavailable.";continue;}
      if(h.weightPct===0)continue;
      if(!["EUR","USD"].includes(h.currency)){portfolioReason??="A holding's currency conversion into euros is unavailable.";continue;}
      const move=holdingToday(h,inputs,ms);
      if(move)priceAges.push(move.freshness);
      if(move&&"afterClose" in move)afterClose.push({symbol:h.symbol,weight:Math.abs(h.weightPct)});
      if(!move)leftOut.push({symbol:h.option?h.option.underlying:h.symbol,option:!!h.option,weight:Math.abs(h.weightPct)});
      const factor=(1+(move?.pct??0)/100)*(h.currency==="USD"?dollar:1);
      if(factor>0)line(h.weightPct,factor);else portfolioReason??="A holding's move today is unavailable.";
    }
    const byCurrency=inputs.account.cashPctByCurrency;
    if(byCurrency&&Object.values(byCurrency).every(num)) {
      for(const [currency,weight] of Object.entries(byCurrency)) {
        if(currency==="USD")line(weight,dollar);
        else if(currency==="EUR")line(weight,1);
        else if(Math.abs(weight)>=0.05)portfolioReason??=`Today's cash in ${currency} cannot be converted to euros.`;
      }
    } else if(inputs.account.baseCurrency==="USD") {
      if(!num(inputs.account.cashPct))portfolioReason??="Today's dollar cash weight is unavailable.";
      else line(inputs.account.cashPct,dollar);
    }
    // Lines the weights do not cover (accruals, rounding) stand still; a non-positive start leaves no figure.
    startPct+=100-nowPct;
    if(startPct>0)portfolioPct=(100/startPct-1)*100;else portfolioReason??="Today's account value at yesterday's close is unavailable.";
    if(leftOut.length) {
      const outPct=leftOut.reduce((sum,h)=>sum+h.weight,0), options=leftOut.filter(h=>h.option).length;
      const named=[...new Set(leftOut.filter(h=>!h.option).map(h=>inputs.names[h.symbol]??h.symbol)),...(options?[options===1?"1 option":`${options} options`]:[])];
      const list=andList(named);
      if(outPct>LEFT_OUT_MAX_PCT)portfolioReason??=`Today's prices are missing for ${list} (${outPct.toFixed(1)}% of your portfolio).`;
      else notes.push(`Leaves out ${list} (${outPct.toFixed(1)}% of your portfolio), counted at yesterday's price.`);
    }
    if(afterClose.length) {
      const pct=afterClose.reduce((sum,h)=>sum+h.weight,0),list=andList([...new Set(afterClose.map(h=>inputs.names[h.symbol]??h.symbol))]);
      notes.push(`Counts ${list} (${pct.toFixed(1)}% of your portfolio) at after-hours prices; today's ${afterClose.length===1?"close is":"closes are"} not saved yet.`);
    }
  }
  if(portfolioReason)portfolioPct=null;
  const qqq=inputs.prices.find(p=>p.symbol==="QQQ"&&p.currency==="USD"),qqqMove=quoteMove("QQQ","USD");
  priceAges.push(priceFreshness(qqq,ms));
  const benchmarkReason=commonReason??(qqqMove===null?"Today's Nasdaq 100 price is not read yet.":null);
  const benchmarkPct=benchmarkReason||!fx||qqqMove===null?null:((1+qqqMove.pct/100)*fx.previous/fx.current-1)*100;
  const priceAge=oldestFreshness(priceAges),reason=portfolioReason??benchmarkReason;
  // The earlier rate is named only beside a figure it moved.
  if(oldRate&&(portfolioPct!==null||benchmarkPct!==null))notes.unshift(oldRate);
  return {key:"today",label:"Today",sessionDate:today,portfolioPct,benchmarkPct,gapPp:portfolioPct!==null&&benchmarkPct!==null?portfolioPct-benchmarkPct:null,
    reason,note:notes.length?notes.join(" "):null,portfolioReason,benchmarkReason,freshness:accountAge.state!=="fresh"?accountAge:fxReason?{asOf:fxAge.asOf,state:fxAge.state==="old"?"old" as const:"missing" as const,text:fxReason}:oldestFreshness([accountAge,fxAge,priceAge]),
    accountFreshness:accountAge,priceFreshness:priceAge,fxFreshness:fxAge,fx};
}
function oldestFreshness(ages:Freshness[]):Freshness {
  if(!ages.length)return {state:"missing",asOf:null,text:"Not read yet"};
  const rank={missing:0,old:1,fresh:2};
  const oldest=[...ages].sort((a,b)=>rank[a.state]-rank[b.state]||Date.parse(a.asOf??"")-Date.parse(b.asOf??""))[0]!;
  return oldest.state==="fresh"?{...oldest,freshUntil:earliestFuture(-Infinity,ages.map(a=>a.freshUntil))??(ages.every(a=>a.freshUntil===null)?null:undefined)}:oldest;
}
export function returnWindows(inputs:FirstPageInputs,now:Date|string|number) {
  const history=inputs.performance?.history??[], last=history.at(-1), today=dayAt(now,"America/New_York");
  const window=(key:string,label:string,start:string)=> {
    const base=history.findLast(p=>p.date<=start);
    const calc=(field:"portfolioPct"|"benchmarkPct")=>base&&last&&num(base[field])&&num(last[field])&&base[field]!>-100?((1+last[field]!/100)/(1+base[field]!/100)-1)*100:null;
    const portfolioPct=calc("portfolioPct"),benchmarkPct=calc("benchmarkPct");return {key,label,portfolioPct,benchmarkPct,gapPp:portfolioPct!==null&&benchmarkPct!==null?portfolioPct-benchmarkPct:null};
  };
  const weekday=new Date(`${today}T12:00:00Z`).getUTCDay(), friday=addDay(today,-((weekday+2)%7||7));
  const previousMonth=addDay(today.slice(0,7)+"-01",-1);
  const start=defaultReturnStart(today);
  const longer=[window("week","This week",friday),window("month","This month",previousMonth),window("since",`Since 31 Dec ${start.slice(0,4)}`,start)];
  // The daily return series needs the statement's deposits and daily account value; say so rather than leave a row of dashes unexplained.
  const gap=typeof last?.gap==="string"?last.gap:"";
  const statementNote=!longer.every(w=>w.portfolioPct===null)?null
    :/statement|Deposits/i.test(gap)?"This week and longer: the broker's daily statement does not yet include your deposits and daily account value, so your side stays blank."
    :gap?`This week and longer: ${gap.toLowerCase()}.`:history.length?null:"This week and longer: no daily statement read yet.";
  return {currency:"EUR",through:inputs.performance?.through??null,freshness:freshness(inputs.performance?.through,"returns",now),history,statementNote,
    windows:[todayReturn(inputs,now),...longer]};
}
/** The level watcher's own status file: when it last polled and whether that is recent. */
export function watcherStatus(status:Record<string,unknown>|null,now:Date|string|number,timing?:ScheduleRow["timing"]) {
  const ms=instant(now), asOf=typeof status?.asOf==="string"?status.asOf:null;
  let age=freshness(asOf,LEVEL_STATUS_MAX_AGE_MS,ms);
  const failed=typeof status?.error==="string", runs=scheduledRuns(timing,ms), grace=watchGrace(timing??null);
  const due=scheduledRuns(timing,ms-grace).previous, last=Date.parse(asOf??"");
  // A scheduled overnight/weekend gap is healthy only if the last due poll reported. If the
  // final run is still within its grace, retain that deadline rather than forgive it all night.
  const scheduledPause=Number.isFinite(last)&&last<=ms+5000&&!failed&&runs.previous!==null&&runs.next!==null
    &&runs.next-runs.previous>grace&&(due===null||last>=due-120_000);
  if(scheduledPause)age={...age,state:"fresh",freshUntil:new Date(last>=runs.previous!-120_000?runs.next!:Math.min(runs.next!,runs.previous!+grace)).toISOString()};
  const paused=scheduledPause||status?.inWindow===false&&age.state==="fresh";
  const at=asOf&&Number.isFinite(Date.parse(asOf))?timeAt(asOf):"";
  const nextDay=runs.next===null?null:dayAt(runs.next), today=dayAt(ms);
  const next=scheduledPause?`${nextDay===today||nextDay===addDay(today,1)?"":`${dateText(nextDay!)} `}${timeAt(runs.next!)}`:"";
  const text=!asOf?"The watcher has not reported yet."
    :failed?`The watcher's check at ${at} failed.`
    :scheduledPause?`next check ${next}`
    :paused?"The watcher rests from 23:00 to 07:00."
    :age.state!=="fresh"?`The watcher last checked at ${dayAt(asOf)===dayAt(now)?at:`${dateText(dayAt(asOf))} ${at}`}.`
    :`watcher checked ${at}`;
  return {freshness:failed||paused&&!scheduledPause?{...age,state:"old" as const,freshUntil:undefined}:age,paused,text};
}
/** A line's price: the newest of the page's own quote and the watcher's last poll for that symbol. */
export function linePrice(symbol:string,inputs:Pick<FirstPageInputs,"prices"|"observations">) {
  const quote=inputs.prices.find(p=>p.symbol===symbol||p.symbol===`${symbol}-USD`), observed=inputs.observations.observations[symbol];
  const watched=observed?{price:observed.price,at:new Date(observed.at).toISOString(),source:"watcher"}:undefined;
  const page=quote?{price:quote.price,at:quote.at,source:quote.source}:undefined;
  return !page?watched:!watched?page:Date.parse(watched.at)>Date.parse(page.at)?watched:page;
}
// "80,000" and "700", but "22.36": a line's level reads like a price, never "80000.00".
const levelText=(n:number)=>new Intl.NumberFormat("en-US",{minimumFractionDigits:Number.isInteger(n)?0:2,maximumFractionDigits:2}).format(n);
const tapePriority=[['QQQ','Nasdaq 100'],['SPY','S&P 500'],['IWM','Russell 2000'],['RSP','S&P 500 equal weight'],['SMH','Semis'],['XLK','Tech'],['^VIX','VIX'],['DGS10','10-year yield'],['HYG','Junk bonds'],['USO','Oil (US)'],['GLD','Gold'],['EURUSD','Euro in dollars'],['BTC','Bitcoin'],['ETH','Ether'],['VGK','Europe'],['EWJ','Japan']] as const;
// Decisions and real plan changes first, then what the owner did, then notes and alarms without a verdict;
// a chapter's bare "updated" and notes that change nothing come last.
const changeRank=(r:{verdict?:string;kind:string})=>r.verdict?["needs-you","plan-changed","you-did","changes-nothing"].indexOf(r.verdict)+(r.verdict==="changes-nothing"?1:0):r.kind==="book"?4:3;
/** Pure presentation over shared saved evidence. No files, cache, provider or mutations. */
export function composeFirstPage(inputs:FirstPageInputs,now:Date|string|number=new Date()) {
  const ms=instant(now), at=new Date(ms).toISOString(), today=dayAt(ms), ny=dayAt(ms,"America/New_York"), close=previousUSClose(ms);
  const planSteps=liveBookPlanSteps(inputs.plan,inputs.ideas,ms);
  const accountAge=freshness(inputs.account?.asOf,"account",ms), evidence=inputs.orderEvidence??accountFills(inputs.account), choices=cardChoices(inputs);
  const name=(s:string)=>inputs.names[s]??s;
  const waiting=inputs.open.flatMap(q=>{const status=waitingStatus(q,inputs.ask,ms);return status.visible?[{...q,rowId:`open:${q.id}`,status,statusText:status.text,stateUntil:q.by?new Date(dayStart(addDay(q.by,status.state==="expired"?2:1))).toISOString():undefined,freshness:freshness(q.asked,"record",ms),canAnswer:status.state==="open"&&!!q.asked&&!!q.by}]:[];});
  const orders=inputs.openIdeas.ideas.flatMap(row=>{
    const idea=row.decision;if(!idea?.orderIntent||idea.orderIntent.state!=="open")return [];
    const step=planSteps.find(p=>p.ideaId===idea.id||p.ideaId===idea.rootId);
    const status=orderStatus(idea,{...evidence,planDate:step?.date},cardChoices(inputs,idea,ms),ms);
    if(!status.visible||idea.entryNotBefore&&idea.entryNotBefore>ny)return [];
    const order=idea.orderIntent, odds=composeOdds(idea,inputs,ms), nyTime=order.placeAfter;
    const placeAt=nyTime?new Date(sessionInstant(ny,Number(nyTime.slice(0,2))*60+Number(nyTime.slice(3)))).toISOString():null;
    return [{id:idea.id,rowId:`order:${idea.id}`,symbol:idea.symbol,name:name(idea.symbol),action:idea.action,structure:idea.structure??null,option:!!idea.legs?.length,legs:idea.legs??null,expiry:idea.expiry??null,
      side:order.side,quantity:order.quantity??null,sizePct:idea.sizePctNav??null,quantityText:order.quantity===undefined?"quantity not set":String(order.quantity),limit:order.price,currency:order.currency,unit:order.unit,
      placeAfter:nyTime??null,placeAt,placeAfterText:placeAt?`after ${timeAt(placeAt)}`:null,placeAfterTitle:nyTime?`${nyTime} New York`:null,timeText:placeAt?`after ${timeAt(placeAt)}`:null,timeTitle:nyTime?`${nyTime} New York`:null,sideText:order.side==="buy"?"Buy":"Sell",structureText:idea.legs?.length?`${idea.legs[0]!.right} · strike ${idea.legs[0]!.strike} · ${idea.expiry}`:null,planTitle:step?`${step.date} · ${step.condition}`:null,
      validUntil:order.validUntil,validText:order.validUntil===ny?"good today":`until ${dateText(order.validUntil)}`,
      status,statusText:status.text,stateUntil:orderStateUntil(idea,status,accountAge,ms,step?.date,placeAt),freshness:accountAge,odds,lean:odds.lean,plan:step??null,termsAt:intentAt(idea)}];
  });
  const targetStep=planSteps.filter(p=>num(p.cashMaxPct)&&p.date>=ny).sort((a,b)=>a.date.localeCompare(b.date))[0];
  // Two measures, never mixed: total cash, and free cash after the money behind puts (the Book's
  // target measure). After the open steps, total cash is today's less their sizes, and free cash is
  // that less today's put money; the Book's own planned figure stands in when a step has no size.
  const collateral=putCollateral(inputs.account,inputs.accountSnapshot,inputs.accountStatement), openSteps=planSteps.filter(p=>p.state!=="done");
  const plannedCashPct=openSteps.filter(p=>num(p.cashAfterPct)).sort((a,b)=>a.date.localeCompare(b.date)).at(-1)?.cashAfterPct??null;
  const afterStepsPct=!openSteps.length?null:num(collateral.cashPct)&&openSteps.every(p=>num(p.sizePctNav))?collateral.cashPct-openSteps.reduce((sum,p)=>sum+p.sizePctNav!,0):plannedCashPct;
  const afterStepsFreePct=afterStepsPct!==null&&num(collateral.behindPutsPct)?afterStepsPct-collateral.behindPutsPct:null;
  const cash={...collateral,targetPct:targetStep?.cashMaxPct??null,targetDate:targetStep?.date??null,plannedCashPct,afterStepsPct,afterStepsFreePct,freshness:accountAge,note:!inputs.account?"Account not read yet":!targetStep?"No cash target in your plan":accountAge.state!=="fresh"?`${accountAge.text} · broker not connected`:accountAge.text};
  const pct1=(n:number)=>`${n.toFixed(1)}%`;
  const afterText=afterStepsPct===null?null:afterStepsFreePct===null?`After the open steps, total cash ${pct1(afterStepsPct)}.`
    :afterStepsFreePct<0?`After the open steps, total cash ${pct1(afterStepsPct)}: ${pct1(-afterStepsFreePct)} short of the ${pct1(collateral.behindPutsPct!)} behind puts.`
    :`After the open steps, total cash ${pct1(afterStepsPct)}, ${pct1(afterStepsFreePct)} of it free after puts.`;
  const plan=inputs.standingPlans.find(p=>/btc|bitcoin/i.test(p.scoreSymbol+" "+p.name))??inputs.standingPlans[0];
  const week=plan?.thisWeek, score=plan?.currentScore;
  const purchaseAt=week?.evidence.fillsAsOf??week?.evidence.through??null;
  // The broker statement's own last day: the account reading can cover today while earlier days wait for it.
  const statementThrough=week?.evidence.statementThrough??week?.evidence.through;
  const unconfirmed=`Purchase not confirmed: broker statement through ${statementThrough?dateText(statementThrough):"unknown"}`;
  // Only the bitcoin pair: "BTC" is also a US fund whose close is a fraction of bitcoin's price.
  const btcSpot=inputs.prices.filter(p=>p.symbol==="BTC-USD"&&p.currency==="USD"&&positive(p.price)&&Number.isFinite(Date.parse(p.at))&&Date.parse(p.at)<=ms)
    .toSorted((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
  const nearestBand=btcSpot&&plan?.bandRule?.lines.reduce((nearest,line)=>!nearest||Math.abs(Math.log(btcSpot.price/line.priceUSD))<Math.abs(Math.log(btcSpot.price/nearest.priceUSD))?line:nearest);
  const spotAgainst=btcSpot&&nearestBand?{priceUSD:btcSpot.price,asOf:btcSpot.at,freshness:freshness(btcSpot.at,"crypto-line",ms),
    againstText:Math.abs(Math.log10(btcSpot.price/nearestBand.priceUSD))<=1e-9?`on the ${bandLineName(nearestBand.percentile)} line`:`${Math.abs((btcSpot.price/nearestBand.priceUSD-1)*100).toFixed(1)}% ${btcSpot.price>nearestBand.priceUSD?"above":"below"} the ${bandLineName(nearestBand.percentile)} line`}:null;
  const bitcoin=plan?{planId:plan.planId,name:plan.name,week:week?.week??null,scheduledPct:week?.scheduledPctPortfolio??null,scheduledPctPortfolio:week?.scheduledPctPortfolio??null,weekEnd:week?addDay(week.week,6):null,status:week?.status??null,
    statusText:week?.instruction??(!week?"Purchase not confirmed":week.scheduled===0?"Nothing to buy this week":freshness(purchaseAt,week.evidence.fillsAsOf?"account":2*864e5,ms).state!=="fresh"?unconfirmed:week.status==="bought"?"Bought":week.status==="partly bought"?(week.evidence.statusFromSeenExecutions?"Partly bought so far":"Partly bought"):week.status==="not bought"?"Not bought yet · due by Sun":unconfirmed),
    score:score?.score??null,multiplier:score?.row?.multiplier??null,progressPct:plan.goalProgress.progressPct,
    bandRule:plan.bandRule?{...plan.bandRule,spot:spotAgainst,freshness:freshness(plan.bandRule.fitSunday,8*864e5,ms)}:null,
    reading:inputs.bitcoinReading?{...inputs.bitcoinReading,freshness:freshness(inputs.bitcoinReading.asOf,"score",ms)}:null,goalProgressPct:plan.goalProgress.progressPct,goal:plan.goalProgress.goal?{amount:plan.goalProgress.goal,currency:plan.goalProgress.currency??plan.currency}:null,goalAmount:plan.goalProgress.goal,goalCurrency:plan.goalProgress.currency??plan.currency,bandEdges:[...new Set((plan.table??[]).flatMap(r=>[r.min,r.max]).filter(n=>n>0&&n<100))],history:inputs.scoreHistory[plan.scoreSymbol]??[],bands:plan.table,
    freshness:freshness(score?.date,"score",ms),purchaseFreshness:freshness(purchaseAt,week?.evidence.fillsAsOf?"account":2*864e5,ms)}:null;
  const lineSources=[...inputs.levels,...inputs.priceWatch.plans.flatMap(w=>{
    const i=w.decision, watch=i.marketWatch;return watch&&w.status==="agreed"&&w.open!==false?watch.levels.map(l=>({symbol:i.symbol,op:"below" as const,level:l,basis:"close" as const,note:i.invalidation??"Agreed close watch",until:watch.eventUntil})):[];
  })];
  const uniqueLines=new Map(lineSources.map(l=>[JSON.stringify([l.symbol,l.op,l.level,l.basis,l.until??null]),l]));
  // Watched means the live watcher says so: its last poll is recent and it had a current price for
  // the symbol. Its own poll prices give the distance unless the page holds a newer quote.
  const watcher=watcherStatus(inputs.levelStatus,ms,inputs.watchSources?.schedule?.find(w=>w.key==="price-lines")?.timing);
  const lines=[...uniqueLines.entries()].flatMap(([key,l])=>{
    if(l.until&&l.until<today)return [];
    const price=linePrice(l.symbol,inputs), value=price?.price, priceAt=price?.at??null;
    const priceAge=freshness(priceAt,price?.source==="watcher"?levelPriceMaxAge(l.symbol):l.symbol.endsWith("=F")?"futures":/BTC|ETH|-USD/.test(l.symbol)?"crypto-line":"line",ms);
    const held=inputs.account?.holdings.some(h=>h.symbol===l.symbol),label=inputs.labels.find(x=>x.symbol===l.symbol)?.label;
    const sellLine=held&&(label==="trade"||label==="new-money");
    // A hit stays at the top of the box until the next US regular open after it.
    const fired=arr(inputs.levelState?.notices).filter(n=>n.levelKey===key&&(n.kind==="touch"||n.kind==="confirmed"))
      .map(n=>({n,at:noticeAt(n)})).filter(h=>h.at!==null&&h.at<=ms&&ms<nextUSOpen(h.at)).sort((a,b)=>b.at!-a.at!)[0];
    const coverage=arr(inputs.levelStatus?.coverage).find(c=>c.symbol===l.symbol);
    const armed=watcher.freshness.state==="fresh"&&coverage?.state==="current";
    const distancePct=positive(value)&&["below","above"].includes(l.op)?(l.level/value-1)*100:null;
    const why=fired?null:armed?null:watcher.freshness.state!=="fresh"?watcher.text:coverage?"The watcher had no current price for it at its last check.":"The watcher does not cover it yet.";
    return [{...l,rowId:`line:${key}`,...(inputs.displayedRevisions?.levels!==undefined?{agreementsRevision:inputs.displayedRevisions.levels}:{}),name:name(l.symbol),sellLine,lineText:`${sellLine?"sell":"alarm"} ${l.op==="dropPct"||l.op==="risePct"?`${levelText(l.level)}% ${l.op==="dropPct"?"under":"over"} the last close`:`${l.op} ${levelText(l.level)}`}${l.basis==="close"?" at the close":" (touch)"}`,
      price:value??null,priceAt,priceSource:price?.source??null,distancePct,freshness:watcher.freshness,priceFreshness:priceAge,notWatchedReason:why,stateUntil:earliestFuture(ms,[armed&&!fired?watcher.freshness.freshUntil:null,fired?nextUSOpen(fired.at!):null,l.until?dayStart(addDay(l.until,1)):null]),state:fired?"fired":armed?"armed":"not-watched",firedAt:fired?new Date(fired.at!).toISOString():null,stateText:fired?hitText(fired.n,fired.at!,today):armed&&l.until&&l.until<=addDay(today,3)?`Expires ${dateText(l.until)}`:armed?"Watched":"Not watched",telegram:!!fired&&object(fired.n.channels).telegram==="accepted"}];
  }).sort((a,b)=>Number(b.state==="fired")-Number(a.state==="fired")||Math.abs(a.distancePct??Infinity)-Math.abs(b.distancePct??Infinity)||Number(b.sellLine)-Number(a.sellLine));
  const marketChapter=inputs.chapters.find(c=>/market/i.test(c.path))??inputs.book?.first.find(c=>/market/i.test(c.path));
  const headline=bookHeadline(marketChapter?.now.split('\n').map(s=>s.trim()).find(s=>s&&!s.startsWith('#')&&!s.startsWith('```'))??null);
  const changes={since:close.at,view:headline,viewDate:marketChapter?.updated??null,freshness:freshness(marketChapter?.updated,"book",ms),
    rows:inputs.changes.rows.filter(r=>/^\d{4}-\d{2}-\d{2}$/.test(r.at)?r.at>=dayAt(close.at)&&r.at<=today:Date.parse(r.at)>Date.parse(close.at)&&Date.parse(r.at)<=ms).sort((a,b)=>changeRank(a)-changeRank(b)||b.at.localeCompare(a.at)),warnings:inputs.changes.warnings};
  const calendar={checkedAt:inputs.calendarEvidence.checkedAt,freshness:freshness(inputs.calendarEvidence.checkedAt,"calendar",ms),rows:inputs.calendar.filter(e=>e.date<=addDay(today,7)&&(e.at?Date.parse(e.at)>ms:e.date>=today)).map(e=>({...e,rowId:`event:${e.kind}:${e.date}:${e.title}`,whenText:`${dateText(e.date)}${e.at?` ${timeAt(e.at)}`:e.timing?` · ${e.timing}`:""}`}))};
  const holdings=(inputs.account?.holdings??[]).map((h,index)=>{
    const symbol=("option" in h?h.option.underlying:h.symbol), history="option" in h?[]:(inputs.histories[h.symbol]??[]).slice(-60),price=inputs.prices.find(p=>p.symbol===h.symbol&&p.currency===h.currency&&!("option" in h)),move=holdingToday(h,inputs,ms);
    const nearest=lines.filter(l=>l.symbol===symbol&&l.distancePct!==null).sort((a,b)=>Math.abs(a.distancePct!)-Math.abs(b.distancePct!))[0];
    const crossing="nextLotCrosses1y" in h&&typeof h.nextLotCrosses1y==="string"&&Number.isFinite(Date.parse(h.nextLotCrosses1y))?h.nextLotCrosses1y:null,days=crossing?Math.max(0,Math.ceil((Date.parse(crossing)-Date.parse(today))/864e5)):null;
    return {...h,rowId:`holding:${h.symbol}:${index}`,...(inputs.displayedRevisions?.labels!==undefined?{agreementsRevision:inputs.displayedRevisions.labels}:{}),name:name(symbol),label:inputs.labels.find(l=>l.symbol===symbol)?.label??null,
      // Today's move follows the same rule as the You row; without one the cell stays empty rather than show yesterday's.
      closes60:history,todayPct:move?.pct??null,chg1d:move?.pct??null,price:move?.price??price?.price??h.last??null,priceAt:move?.at??price?.at??h.markAsOf??inputs.account?.markAsOf??null,
      freshness:accountAge,priceFreshness:move?.freshness??freshness(price?.at,price?.label==="Delayed"?"delayed":"price",ms),closesFreshness:freshness(history.at(-1)?.date,"closes",ms),
      nearestLine:nearest??null,nearestLineText:nearest?`${nearest.sellLine?"sell":"alarm"} ${nearest.level} · ${Math.abs(nearest.distancePct!).toFixed(1)}%`:null,
      oneYearText:"option" in h?"—":"heldOver1yPct" in h&&h.heldOver1yPct===100?"all lots":days!==null?`from ${dateText(crossing!)}`:"—",daysToOneYear:days};
  }).sort((a,b)=>(b.weightPct??-Infinity)-(a.weightPct??-Infinity));
  const nyClock=sessionClock(at),opened=usRegularCloseMinute(nyClock.date)!==undefined&&nyClock.minute>=570,todayAt:string[]=[];
  // A saved close stamped with a bare date is that session's day, not UTC midnight.
  const quoteDay=(q:SitePrice)=>q.quoteDay??(/^\d{4}-\d{2}-\d{2}$/.test(q.at)?q.at:dayAt(q.at,"America/New_York"));
  const closedDate=inputs.prices.filter(p=>p.sessionClose===ny).map(p=>p.sessionClose!).sort().at(-1)??null;
  const tape={freshness:freshness(closedDate??inputs.market?.lastSession,"closes",ms),closedDate,note:"overnight move: not yet available",rows:tapePriority.map(([symbol,label])=>{
    const identity=TAPE_ROWS.find(r=>r.fundSymbol===symbol||r.realSymbol===symbol||r.realSymbol===`${symbol}-USD`||r.label===label);
    const priceSymbol=identity?.realSymbol??symbol,real=inputs.market?.realLevels?.find(r=>r.symbol===priceSymbol);
    // "BTC" and "ETH" are also US fund tickers: a crypto row reads only its own pair, never a fund's close, move or history.
    const crypto=!!identity?.crypto,own=crypto?priceSymbol:symbol;
    // The euro row shows the same rate reading Today's return uses.
    const market=crypto?undefined:inputs.market?.rows.find(r=>r.symbol===symbol),proxy=crypto?undefined:inputs.prices.find(p=>p.symbol===symbol),direct=symbol==="EURUSD"?euroRate(inputs,ms)?.quote:inputs.prices.find(p=>p.symbol===priceSymbol);
    const history=(inputs.histories[own]??[]).length?inputs.histories[own]!.slice(-30):real?.closes30??[];
    const level=identity?.kind==='fund'?null:direct?.price??(proxy&&proxy.source==="Coinbase"?proxy.price:null)??real?.close??null;
    const realFallback=!direct&&level!==null&&!(proxy&&proxy.source==="Coinbase")&&!!real;
    const p=realFallback?undefined:direct??proxy;
    const yieldRow=symbol==='DGS10',previous=p?.previousClose??real?.closes30?.at(-2)?.close;
    const chg1d=yieldRow?null:realFallback?real?.chg1d??null:p?.changePct??real?.chg1d??(market&&"chg1d" in market?market.chg1d:null)??null;
    const sourceAt=p?.at??real?.asOf??history.at(-1)?.date??null;
    // Once today's US session has opened, a market whose own newest quote is older takes its fund's
    // move from today (the fund already gives its 20 days and shape); with neither, the row names its
    // close day rather than show that day's move under "Today".
    const rowDay=p?quoteDay(p):real?.asOf?.slice(0,10)??history.at(-1)?.date??null;
    // A real row marked stale already predates the last completed session, even before today's open.
    const staleRealLevel=realFallback&&!!real&&'stale' in real&&real.stale===true;
    const viaFund=!staleRealLevel&&opened&&identity?.kind==='real'&&identity.fundSymbol===symbol&&!!proxy&&(proxy.sessionClose===ny||rowDay!==ny)&&quoteDay(proxy)===ny&&num(proxy.changePct)?proxy:undefined;
    const closeDay=(staleRealLevel||opened)&&!viaFund&&rowDay!==null&&rowDay<ny?rowDay:null;
    if(viaFund)todayAt.push(viaFund.at);else if(p&&rowDay===ny)todayAt.push(p.at);
    return {symbol,name:label,priceSymbol,unit:identity?.unit??(yieldRow?'yield':'points'),level,levelText:level===null?'fund':String(level),chg1d:viaFund&&!yieldRow?viaFund.changePct!:chg1d,
      sessionClose:viaFund?.sessionClose??p?.sessionClose??null,moveVia:viaFund?symbol:null,moveAt:viaFund?.at??null,moveFreshness:viaFund?priceFreshness(viaFund,ms):null,closeDay,
      chg1dPt:yieldRow&&num(level)&&num(previous)?level-previous:null,chg20d:market&&"chg20d" in market?market.chg20d:real?.chg20d??null,
      closes30:history,asOf:sourceAt,freshness:p?.sessionClose?priceFreshness(p,ms):freshness(sourceAt,p?identity?.crypto?90_000:p.label==='Delayed'?'delayed':'price':'closes',ms)};
  })};
  const rawBreadth=inputs.market?.breadth, breadthHistory=arr(rawBreadth?.history), latest=object(rawBreadth?.latest);
  const rawWr=inputs.market?.williamsR14w, wrAsOf=arr(rawWr?.funds).find(f=>f.symbol==="QQQ")?.asOf;
  const breadth={...rawBreadth,history:breadthHistory.slice(-60),freshness:freshness(typeof latest.asOf==="string"?latest.asOf:inputs.market?.lastSession,"breadth",ms),
    ...(rawWr ? {williamsR14w:{...rawWr,freshness:freshness(typeof wrAsOf==="string"?wrAsOf:null,"closes",ms)}} : {})};
  const giants=(inputs.market?.giants??[]).map(g=>{
    const held=inputs.account?.holdings.filter(h=>h.symbol===g.symbol&&h.currency==="USD"&&!("option" in h));
    const weightPct=!held||held.some(h=>h.weightPct===null)?null:held.reduce((sum,h)=>sum+h.weightPct!,0);
    return {...g,name:g.label,weightPct,weightAsOf:inputs.account?.asOf??null,weightFreshness:accountAge,freshness:freshness(g.asOf,"closes",ms)};
  });
  const giantsAge=oldestFreshness(giants.map(g=>g.freshness));
  const rawCheck=inputs.check;
  const extraDisagreements: FirstPageCheck["disagreements"] = [];
  if (rawCheck && rawCheck.agreementsRevision !== undefined && inputs.displayedRevisions) {
    for (const [section, rowId, rev] of [
      ["plan", "orders", inputs.displayedRevisions.plan],
      ["levels", "lines", inputs.displayedRevisions.levels],
      ["labels", "holdings", inputs.displayedRevisions.labels],
    ] as const) {
      if (rev !== undefined && rev !== rawCheck.agreementsRevision) {
        const id = `displayed-revision:${section}`;
        if (!rawCheck.disagreements.some(d => d.id === id)) {
          extraDisagreements.push({ id, rowId, message: `Displayed ${section} was built from agreements revision ${rev}, while agreements.json is at revision ${rawCheck.agreementsRevision}.` });
        }
      }
    }
  }
  const check = rawCheck ? (extraDisagreements.length ? { ...rawCheck, result: "failed" as const, disagreements: [...rawCheck.disagreements, ...extraDisagreements] } : rawCheck) : null;
  const checkAge=freshness(check?.checkedAt,"agreement",ms);
  const agreement={...check,freshness:checkAge,text:!check?"Not checked yet":checkAge.state!=="fresh"?`Not checked since ${timeAt(check.checkedAt)}`:check.result==="passed"?`Checked against your agreements and account at ${timeAt(check.checkedAt)}`:check.result==="failed"?`Disagrees with your agreements and account on ${check.disagreements.length} items`:"Agreement check unavailable",disagreements:check?.disagreements??[]};
  const band=bitcoin?.bandRule as {fittedAt?:string;latestAction?:{text?:string;noticeAt?:string|null}}|null|undefined, reading=inputs.bitcoinReading;
  const watching=composeWatchers(inputs.watchSources??null,{levelStatus:inputs.levelStatus,levelState:inputs.levelState,refresh:inputs.refresh,check,
    bitcoin:bitcoin?{status:bitcoin.status,statusText:bitcoin.statusText,purchaseAsOf:bitcoin.purchaseFreshness?.asOf??null,fittedAt:band?.fittedAt??null,bandText:band?.latestAction?.text??null,noticeAt:band?.latestAction?.noticeAt??null}:null,
    readingAt:reading?.computedAt??null,temperature:reading?.temperature?{value:reading.temperature.value,zone:reading.temperature.zone}:null},ms);
  return {at,date:today,clock:marketClock(at),agreement,account:inputs.account?{asOf:inputs.account.asOf,source:inputs.account.source,freshness:accountAge,text:accountAge.state==="fresh"?`Account: ${inputs.account.source==="flex_eod"?"statement":"saved IBKR"} ${accountAge.text}`:`Account ${accountAge.text} · broker not connected`}:null,
    waiting,orders,ordersFreshness:accountAge,ordersNext:openSteps.filter(p=>p.date>ny).sort((a,b)=>a.date.localeCompare(b.date)).map(p=>`${p.title}, ${dateText(p.date)} · ${p.condition}`)[0]??null,planSteps:planSteps.map(p=>{const idea=inputs.openIdeas.ideas.find(i=>i.id===p.ideaId||i.decision?.rootId===p.ideaId)?.decision;return {...p,...(inputs.displayedRevisions?.plan!==undefined?{agreementsRevision:inputs.displayedRevisions.plan}:{}),status:planStepStatus(p,idea,evidence,idea?cardChoices(inputs,idea,ms):[],ms)};}),bitcoin,watcher:{asOf:watcher.freshness.asOf,text:watcher.text,paused:watcher.paused},cash:{...cash,text:!inputs.account?"Account not read yet":cash.targetPct===null?"No cash target in your plan":`${cash.freePct!==null&&cash.freePct<=cash.targetPct?"On target: free":"Free"} cash ${cash.freePct!==null?pct1(cash.freePct):"unknown"} after puts, at most ${cash.targetPct}% by ${dateText(cash.targetDate!)}.${accountAge.state!=="fresh"?` · ${accountAge.text} · broker not connected`:""}`,afterText:inputs.account&&cash.targetPct!==null?afterText:null},lines,changes,calendar,returns:returnWindows(inputs,ms),holdings,tape:{...tape,todayAt:todayAt.sort().at(-1)??null},breadth,giants,watching,switches:inputs.switches,errors:inputs.errors.map(e=>typeof e==="string"?{block:"changes",text:e}:e),
    ages:{waiting:freshness(inputs.open.map(q=>q.asked).filter((s):s is string=>!!s).sort().at(-1),"record",ms),orders:accountAge,bitcoin:bitcoin?.freshness??freshness(null,"score",ms),cash:accountAge,lines:watcher.freshness,changes:changes.freshness,calendar:calendar.freshness,returns:freshness(inputs.performance?.through,"returns",ms),holdings:accountAge,tape:tape.freshness,breadth:breadth.freshness,giants:giantsAge,agreement:checkAge}};
}
export type FirstPageData = ReturnType<typeof composeFirstPage>;

/** Shared full execution coverage for the desk and the page, beyond the account summary's slice. */
export function readOrderEvidence(asOf:string|null,ideas:Idea[],plan:PlanStep[],now:Date|string|number):OrderEvidence {
  const ms=instant(now), cfg=config(), scope=cfg.ibkr.account??flexPositions()?.account;
  const readings=savedAccountReadings(scope).filter(r=>Date.parse(r.fetchedAt)<=ms);
  const earliest=[...ideas.map(i=>dayAt(intentAt(i),"America/New_York")),...plan.map(p=>p.date)].sort()[0]??dayAt(ms);
  const statement=flexTrades(earliest), scoped=!!scope&&!!statement&&(!statement.account||statement.account===scope);
  const rawFills:OrderFill[]=scoped?statement.trades.filter(t=>(t.account??statement.account)===scope).map(t=>({...t,secType:t.assetClass})):[];
  const coveredUntil=scoped&&(statement.account===scope||statement.trades.length>0&&statement.trades.every(t=>t.account===scope))?statement.coveredUntil:"";
  const seen=new Set(rawFills.flatMap(f=>f.execId?[f.execId]:[]));
  const newestByDay=new Map<string,string>();
  for(const r of readings)newestByDay.set(dayAt(r.fetchedAt,"America/New_York"),r.fetchedAt);
  for(const reading of readings)for(const fill of reading.fills) {
    const time=readingFillInstant(fill);if(!time||Date.parse(time)>ms||dayAt(time,"America/New_York")<earliest||dayAt(time,"America/New_York")<=coveredUntil)continue;
    if(fill.execId&&seen.has(fill.execId))continue;
    if(!fill.execId&&reading.fetchedAt!==newestByDay.get(dayAt(time,"America/New_York")))continue;
    if(fill.execId)seen.add(fill.execId);rawFills.push(fill);
  }
  return {asOf,rows:rawFills};
}

/** Read taps without AskStore's constructor (which creates tables and changes modes). */
export function readFirstPageAnswers(dataDir:string):FirstPageInputs["ask"] {
  const file=join(dataDir,"private/site/ask.sqlite");
  if(!existsSync(file))return {available:false,turns:[]};
  let db:Database|undefined;
  try {
    db=new Database(file,{readonly:true,strict:true});
    const rows=db.query<{id:string;words:string;context:string;created:number;state:AskTurn["state"];answer:string|null},[]>("SELECT id,words,context,created,state,answer FROM turns ORDER BY seq").all();
    return {available:true,turns:rows.map(r=>({...r,context:JSON.parse(r.context)}))};
  } catch {return {available:false,turns:[]};} finally {db?.close();}
}
export function computeCoreAgreementCheck(
  dataDir: string,
  nowMs: number,
  nowIso: string,
  displayed?: DisplayedAgreementsRevisions,
): FirstPageCheck | null {
  const present = [AGREEMENTS_FILE, DESK_VIEW_FILE, BOOK_STATE_FILE, PROJECTION_FILE].some(f => existsSync(join(dataDir, f)));
  if (!present) return null;
  const disagreements: FirstPageCheck["disagreements"] = [];
  const gate = checkAgreementsReleaseGate(dataDir);
  if (!gate.ok) {
    for (const message of gate.errors) disagreements.push({ id: "agreements-gate", message });
  }
  const ag = readAgreements(dataDir);
  if (!ag.ok) {
    disagreements.push({ id: "agreements", message: `agreements.json: ${ag.error}` });
  } else if (displayed) {
    for (const [section, rowId, rev] of [
      ["plan", "orders", displayed.plan],
      ["levels", "lines", displayed.levels],
      ["labels", "holdings", displayed.labels],
    ] as const) {
      if (rev !== ag.data.revision) {
        disagreements.push({
          id: `displayed-revision:${section}`,
          rowId,
          message: `Displayed ${section} was built from agreements revision ${rev ?? "none"}, while agreements.json is at revision ${ag.data.revision}.`,
        });
      }
    }
  }
  const dv = readDeskView(dataDir);
  if (!dv.ok) disagreements.push({ id: "desk-view", message: `desk-view.json: ${dv.error}` });
  const bs = readBookState(dataDir);
  if (!bs.ok) disagreements.push({ id: "book-state", message: `book-state.json: ${bs.error}` });
  const proj = readProjection(dataDir, nowMs);
  if (!proj.ok) {
    disagreements.push({ id: "projection", message: `projection.json: ${proj.error}` });
  } else if (!proj.fresh) {
    disagreements.push({
      id: "projection-expired",
      message: `projection.json expired at ${proj.data.meta.validUntil} (${proj.data.meta.validUntilReason}).`,
    });
  }
  if (bs.ok && proj.ok && !isProjectionPaired(proj.data, bs.data)) {
    disagreements.push({ id: "projection-pair", message: "projection.json is not paired with book-state.json." });
  }
  const checkedAt = proj.ok ? proj.data.meta.builtAt : bs.ok ? bs.data.builtAt : nowIso;
  return {
    checkedAt,
    result: disagreements.length ? "failed" : "passed",
    disagreements,
    ...(ag.ok ? { agreementsRevision: ag.data.revision } : {}),
  };
}

/** Raw evidence loader, shared with the checker. Always cache-only, even outside HTTP. */
export async function loadFirstPageInputs(tools:Tools,now:Date|string|number=new Date(),prices:SitePrice[]=[]):Promise<FirstPageInputs> {
  return withCachedData(async()=>{
    const ms=instant(now), at=new Date(ms).toISOString(),cfg=config(),errors:FirstPageError[]=[],planErrors:string[]=[];
    const safe=async<T>(read:()=>T|Promise<T>,fallback:T,label:string,blocks:string[]=["changes"]):Promise<T>=>{try{return await read();}catch{errors.push(...blocks.map(block=>({block,text:`${label} unavailable.`})));return fallback;}};
    const json=<T>(file:string):T|null=>{try{return JSON.parse(readFileSync(join(cfg.dataDir,file),"utf8"));}catch{return null;}};
    const chapters: FirstPageInputs["chapters"] = [];
    const dv = readDeskView(cfg.dataDir);
    if (dv.ok) {
      chapters.push({ path: "market", title: "Desk view", updated: dv.data.view.asOf, now: `${dv.data.view.risk}\n\n${dv.data.view.fact}\n\nNext euro: ${dv.data.view.nextEuro}` });
    } else {
      errors.push({ block: "changes", text: `Desk view unavailable: ${dv.error}` });
    }
    const weekly = readWeeklyPage(cfg.dataDir);
    if (weekly && "unavailable" in weekly) {
      errors.push({ block: "changes", text: `Weekly page unavailable: ${weekly.unavailable}` });
    } else if (weekly) {
      chapters.push({ path: weekly.path, title: weekly.title, updated: weekly.date, now: weekly.now });
    }
    const book: FirstPageBook = {
      archived: true,
      archiveNote: "Older chapters are archived.",
      first: weekly && !("unavailable" in weekly)
        ? [{ path: weekly.path, title: weekly.title, updated: weekly.date, now: weekly.now }]
        : dv.ok ? [chapters[0]!] : [],
      chapters: chapters.map(({ path, title, updated }) => ({ path, title, updated })),
    };
    const plan=loadPlanSteps(undefined,cfg.dataDir), open={open:[] as OpenQuestion[],errors:[] as {message:string}[]},labels=loadLabelsForRead(undefined,cfg.dataDir),levels=loadLevelsForRead(undefined,cfg.dataDir),switches=loadSwitchesForRead(undefined,cfg.dataDir);
    for(const [source,blocks] of [[plan.errors,["orders","cash"]],[open.errors,["waiting"]],[labels.errors,["holdings"]],[levels.errors,["lines"]],[switches.errors,["breadth"]]] as const)
      for(const error of source)errors.push(...blocks.map(block=>({block,text:error.message})));
    const [account,market]=await Promise.all([safe(()=>tools.account({absolute:true,detail:true}),null,"Account",["cash","holdings"]),safe(()=>tools.market({breadthSessions:60,detail:true}),null,"Market",["tape","breadth"])]);
    const ideas=readIdeas(),openIdeas=tools.openIdeaFollowThrough(ideas,ms,true);
    const planSteps=liveBookPlanSteps(plan.plan,ideas,ms);
    const standing=standingPlans(planErrors,at,{detail:true}), readings=savedAccountReadings(flexPositions()?.account);
    // The saved reading can land before or after the account it belongs to; the account's own reading wins.
    const accountSnapshot=readings.find(r=>r.fetchedAt===account?.asOf)??readings.filter(r=>r.fetchedAt<=at).at(-1)??null;
    const cards=readBetCards(cfg.dataDir,100), allNotes=readNotes(),choiceWords=Object.fromEntries(allNotes.filter(n=>n.source==="interactive").map(n=>[n.file,n.body]));
    const allSymbols=[...new Set([...(account?.holdings??[]).map(h=>"option" in h?h.option.underlying:h.symbol),...openIdeas.ideas.map(i=>i.symbol),...levels.levels.map(l=>l.symbol),...tapePriority.map(r=>r[0])])];
    const histories=Object.fromEntries(allSymbols.map(s=>[s,bars(s).slice(-60).map(({date,close})=>({date,close}))]));
    const names:Record<string,string>={};
    await Promise.all(allSymbols.map(async s=>{const configured=cfg.dailyPage?.instruments?.[s];if(configured){names[s]=configured.name;return;}const market=marketName(s);if(market){names[s]=market;return;}const issuer=await safe(()=>companyFor(s),undefined,"Company name",["holdings"]);if(issuer?.name)names[s]=issuerName(issuer.name);}));
    const scoreHistory=Object.fromEntries(standing.map(p=>[p.scoreSymbol,standingPlanScores(deskHistoryBars(p.scoreSymbol),p.windows.averageBars,p.windows.rankBars).slice(-365).map(({date,score})=>({date,score}))]));
    const results=await safe(()=>siteResults(tools,(account?.holdings??[]).filter(h=>!("option" in h)&&h.currency==="USD").map(h=>h.symbol)),[],"Results calendar",["calendar"]);
    const calendar=mergeCalendar(planSteps,results,ms,(account?.holdings??[]).map(h=>({...h,name:names["option" in h?h.option.underlying:h.symbol]})));
    for(const row of market?.realLevels??[]) if(row.closes30?.length&&!histories[row.symbol]?.length)histories[row.symbol]=row.closes30;
    const savedPrices:SitePrice[]=allSymbols.flatMap(symbol=>{
      const h=histories[symbol],last=h?.at(-1),previous=h?.at(-2);if(!last)return [];
      const holding=account?.holdings.find(h=>h.symbol===symbol&&!("option" in h)),currency=holding?.currency??"USD";
      return [{symbol,currency,price:last.close,at:new Date(sessionInstant(last.date,usRegularCloseMinute(last.date)??960)).toISOString(),source:"Saved close",label:"Snapshot",...(previous?{changePct:(last.close/previous.close-1)*100}:{})}];
    });
    for(const row of market?.realLevels??[])if(!('stale' in row&&row.stale)&&positive(row.close)&&row.asOf)savedPrices.push({symbol:row.symbol,currency:row.currency,price:row.close,at:row.asOf,source:row.source,label:"Snapshot",...(num(row.chg1d)?{changePct:row.chg1d}:{}),...(row.closes30.at(-2)?{previousClose:row.closes30.at(-2)!.close}:{})});
    for(const asset of arr(market?.crypto.assets)) {
      const spot=object(object(asset.spot).priceUsd),change=object(object(object(asset.spot).changes).d1);
      // Saved under the pair's name: "BTC" and "ETH" are also US funds, whose closes share the USD key.
      if(typeof asset.symbol==="string"&&positive(spot.value)&&typeof spot.asOf==="string")savedPrices.push({symbol:`${asset.symbol}-USD`,currency:"USD",price:spot.value,at:spot.asOf,source:"Coinbase",label:"Snapshot",...(num(change.pct)?{changePct:change.pct}:{})});
    }
    const priceMap=new Map(savedPrices.map(p=>[`${p.symbol}:${p.currency}`,p]));for(const p of prices)priceMap.set(`${p.symbol}:${p.currency}`,p);
    // The level watcher's own quotes reach the first paint without another request; a newer one
    // replaces a saved close or an older stream row (the stream only polls while a page is open).
    const observations=readLevelObservations(),continuous=new Set(TAPE_ROWS.flatMap(r=>[r.realSymbol,r.futuresSymbol]));
    for(const row of watcherRows(observations.observations,symbol=>({symbol,currency:"USD",...(continuous.has(symbol)||symbol.endsWith("-USD")?{continuous:true}:{}),...(symbol.endsWith("-USD")?{crypto:true}:{})}),at)) {
      const had=priceMap.get(`${row.symbol}:USD`);
      if(!had||Date.parse(row.at)>Date.parse(had.at))priceMap.set(`${row.symbol}:USD`,row);
    }
    for(const row of savedSessionCloses(at,undefined,(account?.holdings??[]).flatMap(h=>!("option" in h)&&h.currency==="USD"?[h.symbol]:[])))priceMap.set(`${row.symbol}:USD`,row);

    const displayedRevisions: DisplayedAgreementsRevisions = {
      plan: plan.revision,
      levels: levels.revision,
      labels: labels.revision,
    };

    return {book,chapters,plan:planSteps,open:open.open,labels:labels.labels,levels:levels.levels,switches:switches.switch,ideas,openIdeas,cards,account,accountSnapshot,
      accountStatement:flexPositions(),standingPlans:standing,scoreHistory,changes:readSinceLastLook({since:previousUSClose(ms).at,account:account??undefined,now:ms}),calendar,calendarEvidence:calendarEvidence(),
      performance:await safe(()=>portfolioPerformance(),null,"Returns",["returns"]),market,prices:[...priceMap.values()],histories,euroCloses:await safe(()=>statementEuroRates(),[],"Euro closes",["returns"]),names,ask:readFirstPageAnswers(cfg.dataDir),observations,
      levelState:json("level-watch-state.json"),levelStatus:json("level-watch-status.json"),priceWatch:savedPriceWatch(cfg.dataDir,ms),alarmDelivery:alarmDeliverySummary(readJournal(cfg.dataDir),ms),
      bitcoinReading:readSupplementalReading(join(cfg.dataDir,"btc-reading.json")),displayedRevisions,check:computeCoreAgreementCheck(cfg.dataDir,ms,at,displayedRevisions),refresh:json("account-refresh-status.json"),watchSources:await safe(()=>readWatchSources(cfg.dataDir,ms,allNotes.flatMap(n=>n.job?[{job:n.job,at:n.createdAt,title:n.title,file:n.file}]:[])),null,"Watchers",["watching"]),orderEvidence:readOrderEvidence(account?.asOf??null,ideas,planSteps,ms),choiceWords,errors:[...errors,...planErrors.map(text=>({block:"bitcoin",text}))]};
  });
}

/** Optional private market reading. Public code only validates the supplied numbers. */
export type SupplementalReading = {
  asOf:string; computedAt:string; closeUsd:number;
  temperature:{value:number;zone:"cheap"|"neutral"|"warm"|"dear";trainedThrough:string;note:string}|null;
  bands:{postedAt:string;source:string;rows:{name:string;fromPct:number;toPct:number;lowUsd:number;highUsd:number}[];floor:{at:string;usd:number}|null;current:string}|null;
};
export function readSupplementalReading(path:string):SupplementalReading|null {
  try {
    const r=JSON.parse(readFileSync(path,"utf8")) as SupplementalReading;
    const date=(s:unknown):s is string=>typeof s==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&new Date(s).toISOString().slice(0,10)===s;
    if(!date(r.asOf)||!Number.isFinite(Date.parse(r.computedAt))||!positive(r.closeUsd))return null;
    const t=r.temperature,b=r.bands;
    if(t!==null&&(!t||!num(t.value)||t.value<0||t.value>100||!["cheap","neutral","warm","dear"].includes(t.zone)||!date(t.trainedThrough)||typeof t.note!=="string"))return null;
    if(b!==null&&(!b||!date(b.postedAt)||!/^https?:\/\//.test(b.source)||typeof b.current!=="string"||!Array.isArray(b.rows)||b.rows.some(x=>typeof x.name!=="string"||![x.fromPct,x.toPct,x.lowUsd,x.highUsd].every(num)||x.toPct<x.fromPct||x.lowUsd<=0||x.highUsd<x.lowUsd)||b.floor!==null&&(!date(b.floor.at)||!positive(b.floor.usd))))return null;
    return r;
  } catch{return null;}
}
