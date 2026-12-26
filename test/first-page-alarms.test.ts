import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import {expect,test} from 'bun:test';
import {composeFirstPage,type FirstPageInputs} from '../src/web/first-page';
// @ts-expect-error No-build browser renderer; renderFirstPage is pure and server-safe.
const {renderFirstPage}=await import('../web/js/first.js');

const futures={symbol:'NQ=F',op:'dropPct',level:4,basis:'touch',note:'Futures alarm',until:'2026-10-30'};
const key=JSON.stringify(['NQ=F','dropPct',4,'touch','2026-10-30']);
const near=(symbol:string,level:number):FirstPageInputs['levels'][number]=>({symbol,op:'below',level,basis:'touch',note:'Sell line',until:'2026-10-30'});
function fixture(notices:unknown[],pollAt:string):FirstPageInputs {
 return {book:null,chapters:[],plan:[],open:[],labels:[],levels:[futures,...['AAA','BBB','CCC','DDD','EEE','FFF'].map((s,i)=>near(s,99-i))],switches:[],ideas:[],openIdeas:{ideas:[]},cards:{cards:[],warnings:[]},
  account:null,accountSnapshot:null,standingPlans:[],scoreHistory:{},changes:{rows:[],warnings:[]},calendar:[],calendarEvidence:{checkedAt:'2026-10-22',through:'2026-12-31'},performance:null,market:null,
  prices:['AAA','BBB','CCC','DDD','EEE','FFF'].map(symbol=>({symbol,currency:'USD',price:100,at:pollAt,source:'IBKR',label:'Live'})),histories:{},names:{'NQ=F':'Nasdaq futures'},ask:{available:true,turns:[]},observations:{observations:{},warnings:[]},
  levelState:{notices},levelStatus:{asOf:pollAt,errors:[],coverage:['NQ=F','AAA','BBB','CCC','DDD','EEE','FFF'].map(symbol=>({symbol,state:'current'}))},priceWatch:{plans:[]},alarmDelivery:null,check:null,refresh:null,errors:[]} as unknown as FirstPageInputs;
}
const touch={id:'n1',generation:'g',symbol:'NQ=F',levelKey:key,day:'2026-10-22',kind:'touch',text:'Futures alarm: Nasdaq futures at 20000, down 4% on the day (19:40 Berlin). Nothing was traded.',channels:{telegram:'accepted',lead:'accepted'}};

function scheduledFixture(pollAt:string,days=[1,2,3,4,5,6,7]) {
 const inputs=fixture([],pollAt);
 inputs.watchSources={schedule:[{key:'price-lines',label:'Price lines',cadence:'every 5 minutes',timing:{kind:'interval',timeZone:'Europe/Berlin',days,start:'07:00',end:'23:01',everyMinutes:5}}]} as FirstPageInputs['watchSources'];
 return inputs;
}
const linesBlock=(page:ReturnType<typeof composeFirstPage>,now:string)=>String(renderFirstPage(page,{now:Date.parse(now)})).match(/<section class="first-block first-lines"[\s\S]*?<\/section>/)![0];

test('scheduled overnight pauses keep covered lines watched and the next check in normal colour',()=>{
 for(const now of ['2026-10-22T21:30:00Z','2026-10-23T00:30:00Z']) {
  const inputs=scheduledFixture('2026-10-22T21:00:00Z');
  inputs.levels[1]!.until='2026-10-24';
  inputs.levels.push(near('UNCOVERED',90));
  const page=composeFirstPage(inputs,now), html=linesBlock(page,now);
  expect(page.watcher).toMatchObject({paused:true,text:'next check 07:00'});
  expect(page.ages.lines).toMatchObject({state:'fresh',freshUntil:'2026-10-23T05:00:00.000Z'});
  expect(page.lines.find(l=>l.symbol==='AAA')).toMatchObject({state:'armed',stateText:'Expires 24 Oct'});
  expect(page.lines.find(l=>l.symbol==='BBB')).toMatchObject({state:'armed',stateText:'Watched'});
  expect(page.lines.find(l=>l.symbol==='UNCOVERED')).toMatchObject({state:'not-watched',stateText:'Not watched'});
  expect(html).toContain('next check 07:00');
  expect(html).not.toContain('first-warn');
  // An unreadable page must not keep claiming the overnight pause once the next run is due.
  const beforeOpen=composeFirstPage(inputs,'2026-10-23T04:59:00Z');
  expect(linesBlock(beforeOpen,'2026-10-23T05:00:01Z')).toContain('Not checked');
  expect(linesBlock(beforeOpen,'2026-10-23T05:00:01Z')).toContain('watcher last checked');
 }
});

test('missed final polls, missing watchers and failed checks never become healthy pauses',()=>{
 for(const status of [null,{asOf:'2026-10-22T20:55:00Z',coverage:[{symbol:'AAA',state:'current'}]},{asOf:'2026-10-22T21:00:00Z',error:'failed',coverage:[{symbol:'AAA',state:'current'}]}]) {
  const inputs=scheduledFixture('2026-10-22T21:00:00Z');inputs.levelStatus=status;
  const page=composeFirstPage(inputs,'2026-10-22T21:30:00Z'), html=linesBlock(page,'2026-10-22T21:30:00Z');
  expect(page.lines.every(l=>l.state==='not-watched')).toBe(true);
  expect(page.watcher.paused).toBe(false);
  expect(html).toContain('first-warn');expect(html).not.toContain('next check');
 }
 const inputs=scheduledFixture('2026-10-22T20:55:00Z');
 const grace=composeFirstPage(inputs,'2026-10-22T21:04:00Z');
 expect(grace.ages.lines.freshUntil).toBe('2026-10-22T21:10:00.000Z');
 expect(linesBlock(grace,'2026-10-22T21:10:01Z')).toContain('watcher last checked');
 expect(composeFirstPage(inputs,'2026-10-22T21:10:01Z').watcher.paused).toBe(false);
});

test('the schedule supplies weekend dates and Berlin times across the clock change',()=>{
 const inputs=scheduledFixture('2026-10-23T21:00:00Z',[1,2,3,4,5]);
 const page=composeFirstPage(inputs,'2026-10-23T22:30:00Z');
 expect(page.watcher.text).toBe('next check 26 Oct 07:00');
 expect(page.ages.lines.freshUntil).toBe('2026-10-26T06:00:00.000Z');
 expect(linesBlock(page,'2026-10-23T22:30:00Z')).not.toContain('first-warn');
 const day=composeFirstPage(scheduledFixture('2026-10-22T18:00:00Z'),'2026-10-22T18:30:00Z');
 expect(day.watcher.text).toContain('last checked at 20:00');
 expect(day.lines.every(l=>l.state==='not-watched')).toBe(true);
});

test('a fired alarm leads the box with its hit time until the next US open, whatever the watcher does',()=>{
 // Thursday 22 Oct, 20:30 Berlin: six nearer lines would push a distance-less alarm below the fold.
 const page=composeFirstPage(fixture([touch],'2026-10-22T18:30:00Z'),'2026-10-22T18:30:00Z');
 expect(page.lines[0]).toMatchObject({symbol:'NQ=F',state:'fired',stateText:'Hit today 19:40',firedAt:'2026-10-22T17:40:00.000Z',stateUntil:'2026-10-23T13:30:00.000Z',telegram:true});
 expect(page.lines.slice(1).every(l=>l.state==='armed'&&l.stateText==='Watched')).toBe(true);
 const html=String(renderFirstPage(page,{now:Date.parse('2026-10-22T18:30:00Z')}));
 expect(html).toMatch(/data-row-id="line:[^"]*NQ=F[^"]*"[\s\S]*?first-line-state hit">Hit today 19:40</);
 // After midnight the watcher has stopped polling; the hit stands and names its day.
 const night=composeFirstPage(fixture([touch],'2026-10-22T21:00:00Z'),'2026-10-23T05:00:00Z');
 expect(night.lines[0]).toMatchObject({state:'fired',stateText:'Hit Thu 19:40'});
 expect(String(renderFirstPage(night,{now:Date.parse('2026-10-23T05:00:00Z')}))).toContain('first-line-state hit">Hit Thu 19:40<');
 // The next session's open clears it.
 expect(composeFirstPage(fixture([touch],'2026-10-23T13:35:00Z'),'2026-10-23T13:35:00Z').lines.find(l=>l.symbol==='NQ=F')).toMatchObject({state:'armed',stateText:'Watched'});
 // A notice with its own time uses it; a warning before a close-basis judgement is not a hit.
 const timed=composeFirstPage(fixture([{...touch,at:'2026-10-22T18:06:30Z'}],'2026-10-22T18:30:00Z'),'2026-10-22T18:30:00Z');
 expect(timed.lines[0]!.stateText).toBe('Hit today 20:06');
 expect(composeFirstPage(fixture([{...touch,kind:'warning'}],'2026-10-22T18:30:00Z'),'2026-10-22T18:30:00Z').lines.some(l=>l.state==='fired')).toBe(false);
});
