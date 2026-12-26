import { readAgreements, readAgreementsHistory } from '../agreements';
import { readArchivedPeopleChapter } from '../archive-read';
import { readDeskView } from '../desk-view';
import { readWeeklyPage } from '../weekly-page';
import { loadEventsForWatch, loadPlanSteps } from '../store-readers';
import { readNotes } from '../store';
import { deskTimeZone, config } from '../config';
import { standingPlans } from '../standing-plans';
import { pagePlan } from '../data/daily-page';
import { readWashoutSnapshot } from '../data/quality-screen';
import { budgetStatus, earnings } from "../data/marketdata";
import { lastSession } from "../data/bars";
import { recentJobs } from './jobs';
import { mergeCalendar,calendarEvidence } from './calendar';
import { safely } from './snapshot';
import { describeAgreementHistoryEntry, noteLine, readBetCards } from '../site-data';
import type * as Desk from '../tools';
export async function siteResults(_tools:typeof Desk,symbols:string[]) {
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:deskTimeZone()}).format(new Date());
  // The calendar needs dates only. The full earnings tool also grades old reactions
  // and opens SEC release evidence, which would delay every first HTML paint.
  const rows=await Promise.all([...new Set(symbols)].map(async symbol=>{
    const result=await safely(()=>earnings(symbol));
    return Array.isArray(result) ? result.filter(e=>e.reportDate>=today&&e.reportedEPS===undefined).map(e=>({symbol,date:e.reportDate,confirmed:!!e.dateConfirmation,timing:e.reportTime,
      issuerTime:e.dateConfirmation?.issuerTime,issuerTimeZone:e.dateConfirmation?.issuerTimeZone,source:e.dateConfirmation?.sourceUrl})) : [];
  }));
  return rows.flat();
}
export function planData() {
  const warnings:string[]=[];
  const plans=standingPlans(warnings).flatMap(p=>{
    const display=config().dailyPage?.instruments?.[p.scoreSymbol];
    if(!display)return [{name:p.name,week:p.thisWeek?.week??null,amountPct:p.thisWeek?.pageScheduledPctPortfolio??p.thisWeek?.scheduledPctPortfolio??null,
      purchaseState:p.thisWeek?.purchaseFacts?.confirmedDoneBandReached?'bought':'unavailable',coveredThrough:p.thisWeek?.evidence.through??null,
      ...(p.thisWeek?.status==="paused"?{status:"paused",pausedSince:p.thisWeek.pausedSince}:{})}];
    const row=pagePlan(p,display);return [{name:row.title,week:row.week,amountPct:row.amountPct,purchaseState:row.purchaseState,coveredThrough:row.coveredThrough,
      ...(row.pausedSince?{status:"paused",pausedSince:row.pausedSince}:{})}];
  });
  return {events:loadEventsForWatch(undefined,config().dataDir),plan:loadPlanSteps(undefined,config().dataDir),open:{open:[],errors:[]},standingPlans:plans,warnings,calendarEvidence:calendarEvidence()};
}
export function marketBookData() {
  const dir=config().dataDir;
  const chapters:{path:string;title:string;updated:string;now:string;archived?:boolean;archiveNotice?:string}[]=[];
  const dv=readDeskView(dir);
  const agreements=readAgreements(dir);
  const unavailable=!dv.ok||!agreements.ok;
  if(dv.ok) {
    chapters.push({path:'market',title:'The house view',updated:dv.data.view.asOf,now:`${dv.data.view.risk}\n\nNext euro: ${dv.data.view.nextEuro}`});
    const onSigns=dv.data.signs.filter(s=>s.on).map(s=>s.name??s.summary);
    chapters.push({path:'watch',title:'What could break it',updated:dv.data.view.asOf,now:`${dv.data.view.fact}${onSigns.length?`\n\nActive warning signs: ${onSigns.join('; ')}.`:''}`});
  }
  const weekly=readWeeklyPage(dir);
  if(!unavailable&&weekly&&!('unavailable' in weekly)) {
    chapters.push({path:weekly.path,title:weekly.title,updated:weekly.date,now:weekly.now});
  }
  const people=readArchivedPeopleChapter(dir);
  if(people) {
    chapters.push({
      path:people.path,
      title:people.title,
      updated:people.updated,
      archived:true,
      archiveNotice:people.notice,
      now:`${people.notice}\n\n${people.now}`,
    });
  }
  let washout:ReturnType<typeof readWashoutSnapshot>|{unavailable:true;reason:string};
  try{washout=readWashoutSnapshot();}catch{washout={unavailable:true,reason:'The saved washout list could not be read.'};}
  return {chapters,washout,...(unavailable?{unavailable:true as const,reason:'The current view is unavailable because a required store could not be read.'}:{})};
}
export async function deskData(tools:typeof Desk, note?:string) {
  const notes=readNotes().reverse();
  const selectedNote=note?notes.find(n=>n.file===note||`notes/${n.file}`===note)??null:null;
  return {status:{budget:budgetStatus(),barsThrough:lastSession(),account:await safely(()=>tools.account({})),watcherPrices:'Last saved observations; process health is not inferred.'},jobs:recentJobs(config().dataDir),notes:notes.slice(0,100),selectedNote,calendarEvidence:calendarEvidence()};
}

export async function ideasData(tools:typeof Desk) {
  const dir=config().dataDir;
  const decided:{title:string;updated:string;body:string}[]=[];
  try {
    for(const entry of readAgreementsHistory(dir)) {
      if(entry.op==='init'||entry.op==='migrate'||entry.op==='activate')continue;
      const desc=describeAgreementHistoryEntry(entry);
      const body=[desc.detail!==desc.title?desc.detail:'',entry.ownerWords?.trim()?`Your words: "${entry.ownerWords.trim()}"`:''].filter(Boolean).join('\n\n')||desc.title;
      decided.push({title:desc.title,updated:entry.at.slice(0,10),body});
    }
  } catch { /* unreadable history stays absent */ }
  try {
    for(const note of readNotes(dir)) {
      if(note.source!=='interactive')continue;
      if(/^Tool request\b/i.test(note.title)||/^Owner mode:/i.test(note.title))continue;
      const body=note.body.trim();
      if(!body)continue;
      const title=noteLine(note)||note.title.trim()||'Decision';
      decided.push({title,updated:(note.metadataUpdatedAt??note.createdAt).slice(0,10),body});
    }
  } catch { /* unreadable notes stay absent */ }
  const weekly=readWeeklyPage(dir);
  if(weekly&&!('unavailable' in weekly)&&weekly.decided.trim()) {
    decided.push({title:weekly.title,updated:weekly.date,body:weekly.decided.trim()});
  }
  decided.sort((a,b)=>b.updated.localeCompare(a.updated));
  return {cards:readBetCards(),scoreboard:await safely(()=>tools.scoreboard({limit:0})),decided};
}
