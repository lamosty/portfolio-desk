import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import {expect,test} from 'bun:test';
import {composeFirstPage,freshness,oddsFreshness,orderStateUntil,orderStatus,type FirstPageInputs} from '../src/web/first-page';

function fixture(asOf:string):FirstPageInputs {
 const idea={id:'synthetic-order',createdAt:'2026-10-22T14:00:00Z',source:'interactive',symbol:'SYN',action:'buy',direction:'long',horizonDays:20,thesis:'Synthetic',orderIntent:{kind:'limit',side:'buy',price:100,currency:'USD',unit:'share',quantity:1,state:'open',validUntil:'2026-10-22'}};
 return {book:null,chapters:[],plan:[],open:[{id:'synthetic-question',question:'Proceed?',options:['Yes','No'],asked:'2026-10-22',by:'2026-10-22'}],labels:[],levels:[],switches:[],ideas:[idea],openIdeas:{ideas:[{id:idea.id,decision:idea}]},cards:{cards:[],warnings:[]},
  account:{asOf,source:'ibkr_last_live',baseCurrency:'EUR',cashPct:100,investedPct:0,holdings:[],fillsToday:[]},accountSnapshot:null,standingPlans:[],scoreHistory:{},changes:{rows:[],warnings:[]},calendar:[],calendarEvidence:{checkedAt:'2026-10-22',through:'2026-12-31'},performance:null,market:null,prices:[],histories:{},names:{},ask:{available:true,turns:[]},observations:{observations:{},warnings:[]},levelState:null,levelStatus:null,priceWatch:{plans:[]},alarmDelivery:null,check:null,refresh:null,errors:[]} as unknown as FirstPageInputs;
}

test('timestamp stamps pair Berlin date and time through midnight and DST, preserving date-only observations',()=>{
 for(const [at,words] of [
  ['2026-10-22T23:55:00Z','23 Oct 01:55'],['2026-10-27T23:55:00Z','28 Oct 00:55'],
  ['2026-03-29T00:55:00Z','29 Mar 01:55'],['2026-03-29T01:05:00Z','29 Mar 03:05'],
  ['2026-10-25T00:30:00Z','25 Oct 02:30'],['2026-10-25T01:30:00Z','25 Oct 02:30'],
 ] as const)expect(freshness(at,'record',at).text).toBe(`as of ${words}`);
 expect(freshness('2026-10-22','record','2026-10-23T00:00:00Z')).toMatchObject({text:'as of 22 Oct',freshUntil:null});
});

test('each live rule exposes its own remaining lifetime, and old/missing records omit the deadline',()=>{
 const now='2026-10-22T16:10:00Z';
 expect(freshness('2026-10-22T16:01:00Z','account',now).freshUntil).toBe('2026-10-22T16:11:00.000Z');
 expect(freshness('2026-10-22T16:06:00Z','line',now).freshUntil).toBe('2026-10-22T16:11:00.000Z');
 expect(freshness('2026-10-22T15:41:00Z','agreement',now).freshUntil).toBe('2026-10-22T16:11:00.000Z');
 expect(freshness('2026-10-22T16:09:00Z','price',now).freshUntil).toBe('2026-10-22T16:10:30.000Z');
 expect(freshness('2026-10-22T16:09:00Z','crypto-line',now).freshUntil).toBe('2026-10-22T16:14:00.000Z');
 for(const at of [null,'2026-10-22T15:00:00Z'])expect('freshUntil' in freshness(at,'account',now)).toBe(false);
});

test('outside-session deadlines respect pre-open reading age, holidays, after-hours and half days',()=>{
 expect(freshness('2026-10-21T20:01:00Z','account','2026-10-22T07:00:00Z').freshUntil).toBe('2026-10-22T08:00:00.000Z');
 expect(freshness('2026-10-22T07:58:00Z','account','2026-10-22T07:59:00Z').freshUntil).toBe('2026-10-22T08:08:00.000Z');
 expect(freshness('2026-11-25T21:01:00Z','account','2026-11-26T12:00:00Z').freshUntil).toBe('2026-11-27T09:00:00.000Z');
 expect(freshness('2026-10-22T22:58:00Z','account','2026-10-22T22:59:00Z').freshUntil).toBe('2026-10-22T23:08:00.000Z');
 expect(freshness('2026-11-27T21:55:00Z','account','2026-11-27T21:59:00Z').freshUntil).toBe('2026-11-30T09:00:00.000Z');
 // A US clock change moves 04:00 NY from 08:00 UTC to 09:00 UTC.
 expect(freshness('2026-10-30T20:01:00Z','account','2026-11-01T12:00:00Z').freshUntil).toBe('2026-11-02T09:00:00.000Z');
});

test('dated closes expire when the next eligible session settles, not at midnight or the half-day close',()=>{
 for(const rule of ['closes','returns','breadth'] as const) {
  expect(freshness('2026-10-21',rule,'2026-10-22T16:00:00Z').freshUntil).toBe('2026-10-22T21:00:00.000Z');
  expect(freshness('2026-11-25',rule,'2026-11-27T18:30:00Z').freshUntil).toBe('2026-11-27T22:00:00.000Z');
 }
});

test('declared expiry agrees with a new composition just before and after the boundary',()=>{
 for(const [at,rule,now] of [
  ['2026-10-22T16:01:00Z','account','2026-10-22T16:10:00Z'],
  ['2026-10-22T07:58:00Z','account','2026-10-22T07:59:00Z'],
  ['2026-11-27T21:55:00Z','account','2026-11-27T21:59:00Z'],
  ['2026-10-21','closes','2026-10-22T16:10:00Z'],
  ['2026-11-25','breadth','2026-11-27T18:30:00Z'],
  ['2026-10-22T15:41:00Z','agreement','2026-10-22T16:10:00Z'],
 ] as const) {
  const until=Date.parse(freshness(at,rule,now).freshUntil!);
  expect(freshness(at,rule,until-1).state).toBe('fresh');
  expect(freshness(at,rule,until+1).state).toBe('old');
 }
});

test('composer retains only one minute of a nine-minute-old account and carries row state boundaries',()=>{
 const inputs=fixture('2026-10-22T16:01:00Z'),page=composeFirstPage(inputs,'2026-10-22T16:10:00Z');
 expect(page.account!.freshness.freshUntil).toBe('2026-10-22T16:11:00.000Z');
 expect(page.orders[0]!.stateUntil).toBe('2026-10-22T16:11:00.000Z');
 expect(page.waiting[0]!.stateUntil).toBe('2026-10-22T22:00:00.000Z');
 const expired=composeFirstPage(inputs,'2026-10-23T08:00:00Z');
 expect(expired.orders[0]!.stateUntil).toBe('2026-10-23T22:00:00.000Z');
 expect(expired.waiting[0]!.stateUntil).toBe('2026-10-23T22:00:00.000Z');
 inputs.open[0]!.by='2026-10-25';
 expect(composeFirstPage(inputs,'2026-10-25T00:00:00Z').waiting[0]!.stateUntil).toBe('2026-10-25T23:00:00.000Z');
});

test('a watched line lapses with the watcher\'s last poll, not with the page\'s newer price',()=>{
 const inputs=fixture('2026-10-22T16:09:00Z');
 inputs.levels=[{symbol:'SYN',op:'below',level:100,basis:'touch',note:'Synthetic'}];
 inputs.prices=[{symbol:'SYN',currency:'USD',price:101,at:'2026-10-22T16:09:00Z',label:'Live',source:'fixture'}];
 inputs.levelStatus={asOf:'2026-10-22T16:06:00Z',coverage:[{symbol:'SYN',state:'current'}]};
 const line=composeFirstPage(inputs,'2026-10-22T16:10:00Z').lines[0]!;
 // The watcher polls every 5 minutes; its status stays current for 12.
 expect(line.state).toBe('armed');expect(line.priceFreshness.freshUntil).toBe('2026-10-22T16:14:00.000Z');
 expect(line.freshness.freshUntil).toBe('2026-10-22T16:18:00.000Z');expect(line.stateUntil).toBe('2026-10-22T16:18:00.000Z');
});

test('an earlier order time and execution-day removal bound the row; odds expire on their third US session',()=>{
 const inputs=fixture('2026-10-22T16:09:00Z');
 inputs.openIdeas.ideas[0]!.decision!.orderIntent!.placeAfter='12:11';
 expect(composeFirstPage(inputs,'2026-10-22T16:10:00Z').orders[0]!.stateUntil).toBe('2026-10-22T16:11:00.000Z');
 inputs.openIdeas.ideas[0]!.decision!.orderIntent!.placeAfter=undefined;
 inputs.orderEvidence={asOf:'2026-10-22T23:55:00Z',rows:[{symbol:'SYN',side:'BUY',quantity:1,time:'2026-10-22T16:00:00Z'}]};
 inputs.account!.asOf='2026-10-22T23:55:00Z';
 expect(composeFirstPage(inputs,'2026-10-22T23:59:00Z').orders).toHaveLength(0); // bought yesterday in Berlin
 // A late US fill belongs to today's Berlin row and survives its order's expiry.
 inputs.orderEvidence.rows[0]!.time='2026-10-22T22:30:00Z';
 expect(composeFirstPage(inputs,'2026-10-23T00:01:00Z').orders[0]!.stateUntil).toBe('2026-10-23T08:00:00.000Z');
 expect(composeFirstPage(inputs,'2026-10-23T04:01:00Z').orders[0]!.status.state).toBe('bought');
 const card={status:'computed' as const,symbol:'SYN',timestamp:'2026-10-22T14:30:00Z',currentPrice:100};
 expect(oddsFreshness(card,100,'2026-10-23T16:00:00Z').freshUntil).toBe('2026-10-27T04:00:00.000Z');
});

test('composed expired and skipped orders survive account expiry under their own removal rules',()=>{
 const expiredInputs=fixture('2026-10-23T16:09:00Z');
 const skippedInputs=fixture('2026-10-22T16:09:00Z');
 skippedInputs.cards.cards=[{status:'computed',symbol:'SYN',timestamp:'2026-10-22T14:30:00Z',inputs:{position:{kind:'shares',quantity:1}},ownerChoice:{choice:'skipped',choiceAt:'2026-10-22T15:00:00Z'}}];
 for(const [inputs,date,state,deadline] of [
  [expiredInputs,'2026-10-23','expired','2026-10-23T22:00:00.000Z'],
  [skippedInputs,'2026-10-22','skipped',undefined],
 ] as const) {
  const before=composeFirstPage(inputs,`${date}T16:10:00Z`),after=composeFirstPage(inputs,`${date}T16:20:00Z`);
  expect(before.account!.freshness).toMatchObject({state:'fresh',freshUntil:`${date}T16:19:00.000Z`});
  expect(after.account!.freshness.state).toBe('old');
  expect(before.orders).toHaveLength(1);expect(after.orders).toHaveLength(1);
  for(const page of [before,after]) {
   expect(page.orders[0]!.status.state).toBe(state);
   expect(page.orders[0]!.stateUntil).toBe(deadline);
  }
 }
 expect(composeFirstPage(expiredInputs,'2026-10-23T21:59:59Z').orders).toHaveLength(1);
 expect(composeFirstPage(expiredInputs,'2026-10-23T22:00:00Z').orders).toHaveLength(0);
 expect(composeFirstPage(skippedInputs,'2026-10-24T16:20:00Z').orders[0]!.status.state).toBe('skipped');
 const withdrawn={...skippedInputs.ideas[0]!,orderIntent:{...skippedInputs.ideas[0]!.orderIntent!,state:'withdrawn' as const}};
 const status=orderStatus(withdrawn,{asOf:skippedInputs.account!.asOf,rows:[]},[],'2026-10-22T16:10:00Z');
 expect(status.visible).toBe(false);
 expect(orderStateUntil(withdrawn,status,freshness(skippedInputs.account!.asOf,'account','2026-10-22T16:10:00Z'),'2026-10-22T16:10:00Z')).toBeUndefined();
});
