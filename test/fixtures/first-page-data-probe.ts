import { setSystemTime } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateDemoData } from '../../scripts/demo-data';
const now=new Date('2026-10-22T17:00:00Z');
setSystemTime(now);
const directory=generateDemoData(process.argv[2]!,now);
process.env.DESK_DATA_DIR=directory;
process.env.OML_DIR=join(directory,'sources');
process.env.DESK_ENV_FILE=join(directory,'absent.env');
const {loadFirstPageInputs,composeFirstPage,readSupplementalReading}=await import('../../src/web/first-page');
const tools=await import('../../src/tools');
const inputs=await loadFirstPageInputs(tools,now),page=composeFirstPage(inputs,now);
const {standingPlans}=await import('../../src/standing-plans');
const plans=JSON.parse(readFileSync(join(directory,'standing-plans.json'),'utf8'));
const progress=(patch:object)=>{const row={...plans[0],...patch};writeFileSync(join(directory,'standing-plans.json'),JSON.stringify([row]));return standingPlans([],now.toISOString())[0];};
const other=progress({goal:{amount:10000,currency:'USD'}});
const legacy=progress({goal:undefined,goalValue:10000});
const missing=progress({goal:undefined,goalValue:undefined});
const malformed=join(directory,'malformed-reading.json');writeFileSync(malformed,JSON.stringify({asOf:'bad',computedAt:now.toISOString(),temperature:null,bands:null,closeUsd:12}));
const {parseAskInput,resolveAskContext}=await import('../../src/web/ask-context');
const askInput={id:'fictional-answer-123',words:'Wait for results',context:{page:'/#now',question:'first-demo-question'}};
const rejected=(value:unknown)=>{try{resolveAskContext(parseAskInput(value));return false;}catch{return true;}};
const rejectedMsg=(value:unknown)=>{try{resolveAskContext(parseAskInput(value));return '';}catch(e){return e instanceof Error?e.message:'';}};
const askValidation={questionMovedToNeedsYou:rejectedMsg(askInput).includes('Needs you'),planQuestionMoved:rejectedMsg({...askInput,context:{...askInput.context,page:'/#plan'}}).includes('Needs you'),otherPageRejected:rejected({...askInput,context:{...askInput.context,page:'/#market'}}),plainPageAccepted:resolveAskContext(parseAskInput({id:'fictional-plain-123',words:'Check cash',context:{page:'/#now'}})).page==='/#now'};
console.log(JSON.stringify({askValidation,orders:page.orders.map(r=>({quantity:r.quantity,state:r.status.state})),waiting:page.waiting.length,lines:page.lines.length,holdings:page.holdings.length,
  calendarOptions:page.calendar.rows.filter(r=>r.kind==='option').length,view:!!page.changes.view,score:typeof page.bitcoin?.score,progress:page.bitcoin?.progressPct,
  reading:page.bitcoin?.reading?.temperature?.value,crossCurrencyProgress:other?.goalProgressPct,legacyProgress:legacy?.goalProgressPct,missingProgress:missing?.goalProgressPct,
  malformedReading:readSupplementalReading(malformed),missingReading:readSupplementalReading(join(directory,'missing-reading.json'))}));
