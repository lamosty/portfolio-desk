import { useTelegramOwner } from "./fixtures/telegram-owner";
import {expect,test} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ownerInputWitnesses,verifyOwnerEvidence} from '../src/idea-journal';
import {normalizeDecision,digest,type Decision} from '../src/price-watch-model';
import type {ThreadMessage} from '../src/telegram';

const agreedAt='2027-02-10T15:01:00Z';
const seed:Decision={id:'synthetic-original',createdAt:'2027-02-10T15:00:00Z',source:'interactive',symbol:'SYN',action:'buy',direction:'long',entryMax:100,fillBy:'2027-02-11',horizonDays:20,thesis:'Synthetic terms.'};
function fixture(message:ThreadMessage,run:(root:string,evidence:{kind:'note';reference:string;digest:string})=>void) {
 const root=mkdtempSync(join(tmpdir(),'page-note-consent-'));
 try{
  mkdirSync(join(root,'telegram'));mkdirSync(join(root,'notes'));
  writeFileSync(join(root,'telegram/thread.jsonl'),JSON.stringify(message)+'\n');
  const note=`---\nsource: interactive\ncreatedAt: 2027-02-10T15:02:00Z\n---\n${message.text}\n`;
  writeFileSync(join(root,'notes/decision.md'),note);
  run(root,{kind:'note',reference:'decision.md',digest:digest(note)});
 }finally{rmSync(root,{recursive:true,force:true});}
}
for(const [name,words,context] of [
 ['Ask reply','I agree to those exact terms.',{page:'/#now',about:'An ordinary Ask reply'}],
 ['question tap','Yes',{page:'/#now',about:'Waiting on you',reference:'synthetic-question',detail:'Use those exact terms?'}],
] as const) test(`${name} saved in an interactive note cannot become agreement`,()=>{
 const message:ThreadMessage={direction:'in',source:'page',time:agreedAt,text:words,askId:'synthetic-ask',pageContext:context};
 fixture(message,(root,evidence)=>{
  const agreement={words,agreedAt,evidence};
  expect(ownerInputWitnesses(root,[message])).toEqual([]);
  expect(()=>verifyOwnerEvidence(root,{...agreement,evidence:{kind:'telegram',reference:agreedAt,digest:digest(words)}})).toThrow();
  const previous=normalizeDecision(seed,undefined);
  expect(()=>normalizeDecision({...seed,id:'synthetic-agreement',createdAt:'2027-02-10T15:03:00Z',ownerAgreement:agreement},previous,a=>verifyOwnerEvidence(root,a))).toThrow('does not match');
  expect(previous.watchIdentity?.consentStatus).toBe('proposed');
 });
});
test('the same interactive note corroborated by real retained Telegram input still agrees',()=>{
 const message:ThreadMessage={direction:'in',time:agreedAt,text:'I agree to those exact terms.'};
 fixture(message,(root,evidence)=>{
  const previous=normalizeDecision(seed,undefined);
  const agreed=normalizeDecision({...seed,id:'synthetic-agreement',createdAt:'2027-02-10T15:03:00Z',ownerAgreement:{words:message.text,agreedAt,evidence}},previous,a=>verifyOwnerEvidence(root,a));
  expect(agreed.watchIdentity?.consentStatus).toBe('agreed');
  expect(ownerInputWitnesses(root,[message])).toHaveLength(1);
 });
});

useTelegramOwner();

test('legacy private-owner evidence remains valid; new sender and group identities must match the configured owner',()=>{
 const legacy:ThreadMessage={direction:'in',time:agreedAt,text:'Keep the synthetic plan.'};
 for(const telegram of [undefined,{chat:{id:7,type:'group'},from:{id:7}},{chat:{id:7,type:'private'},from:{id:8}},{chat:{id:8,type:'private'},from:{id:8}}]){
  const message=telegram?{...legacy,telegram}:legacy;
  fixture(message,(root,noteEvidence)=>{
   const agreement={agreedAt,words:message.text,evidence:{kind:'telegram' as const,reference:agreedAt,digest:digest(message.text)}};
   if(telegram){expect(ownerInputWitnesses(root,[message])).toEqual([]);expect(()=>verifyOwnerEvidence(root,agreement)).toThrow();expect(()=>verifyOwnerEvidence(root,{...agreement,evidence:noteEvidence})).toThrow();}
   else {expect(ownerInputWitnesses(root,[message])).toHaveLength(1);expect(()=>verifyOwnerEvidence(root,agreement)).not.toThrow();expect(()=>verifyOwnerEvidence(root,{...agreement,evidence:noteEvidence})).not.toThrow();}
  });
 }
});
