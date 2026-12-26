import {html,arr} from './util.js';

export function askSheet(about) {
 return html`<div class="grab"><h3>Ask the desk</h3><button class="close" data-close aria-label="Close Ask">×</button></div><div class="ask-heading"><span class="chip" data-ask-about>About: ${about}</span><p class="sub">One conversation with your desk. Replies stay here.</p></div><div class="ask-thread" role="log" aria-label="Conversation" aria-live="polite" data-ask-thread><p class="empty">Reading your conversation…</p></div><div class="ask-compose"><p class="sub ask-status" role="status" data-ask-status>Connecting to the desk…</p><form data-ask-form><label class="kicker" for="ask-words">Your question</label><textarea id="ask-words" name="question" rows="3" maxlength="4000" placeholder="What would change your view?" required disabled></textarea><div class="ask-actions"><button type="button" class="sub" data-ask-suggest>What changes your view?</button><button type="submit" class="btn" disabled>Send question <span aria-hidden="true">↑</span></button></div></form><p class="sub ask-error" role="alert" data-ask-error></p></div>`;
}

export function askMessages(view) {
 const messages=[...arr(view.messages)];
 for(const t of arr(view.turns)) {
  if(!messages.some(m=>m.requestId===t.requestId&&m.direction==='in')) messages.push({direction:'in',text:t.words,about:t.about,time:new Date(t.created).toISOString()});
  if(t.answer&&!messages.some(m=>m.requestId===t.requestId&&m.direction==='out')) messages.push({direction:'out',text:t.answer,time:new Date(t.created+1).toISOString(),failed:t.state==='failed'});
 }
 messages.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time));
 return html`${messages.length?messages.slice(-40).map(m=>html`<article class="ask-message ${m.direction==='in'?'owner':'desk'} ${m.failed?'failed':''}"><div class="ask-who">${m.direction==='in'?'You':'The desk'}${m.about?html`<span> · ${m.about}</span>`:''}</div><div class="ask-words">${m.text}</div></article>`):html`<p class="empty">Ask about the decision in front of you. The desk has your shared conversation for context.</p>`}`;
}

export function createAsk({panel,show,unauthorized,isDemo}) {
 let open=false, stream=null, context=null, view={}, request=null, sending=false, generation=0;
 const find=s=>panel.querySelector(s);
 async function read(path,options={}) {
  const r=await fetch(path,{cache:'no-store',...options});
  if(r.status===401) {unauthorized();throw Error('Sign in again.');}
  const payload=await r.json();
  if(!r.ok)throw Error(payload.data?.error??payload.error??'The desk connection could not be reached.');
  return payload.data??payload;
 }
 function paint(next) {
  if(!open)return;view=next;
  const thread=find('[data-ask-thread]'),nearBottom=thread.scrollHeight-thread.scrollTop-thread.clientHeight<100;
  thread.innerHTML=String(askMessages(view));
  if(nearBottom)thread.scrollTop=thread.scrollHeight;
  const working=arr(view.turns).some(t=>t.state==='working'),queued=arr(view.turns).some(t=>t.state==='queued');
  find('[data-ask-status]').textContent=!view.enabled?view.reason??'Ask is unavailable.':working?'The desk is working. You can leave this sheet and come back.':queued?'Your question is queued with the desk.':'Ready · answers appear here.';
  find('[data-ask-status]').classList.toggle('working',working||queued);
  find('textarea').disabled=!view.enabled||sending;
  find('[type=submit]').disabled=!view.enabled||sending;
 }
 async function submit() {
  const words=find('textarea')?.value;
  if(sending||!view.enabled||!words?.trim())return;
  const token=generation;
  if(!request||request.words!==words||JSON.stringify(request.context)!==JSON.stringify(context)) request={id:'ask_'+crypto.randomUUID(),words,context:{...context}};
  // Closing/reopening the sheet can clear or replace its mutable draft while
  // session-CSRF lookup is pending. A clicked Send owns this immutable payload.
  const body=JSON.stringify(request);
  sending=true;find('[data-ask-error]').textContent='';paint(view);
  try {
   const session=await fetch('/auth/session',{cache:'no-store'});
   if(session.status===401){unauthorized();return;}
   if(!session.ok)throw Error('Sign in again before sending.');
   const {csrfToken}=await session.json();
   const ack=await read('/api/ask',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},body});
   if(ack.accepted!==true)throw Error('The desk could not confirm this send.');
   if(token!==generation)return;
   find('textarea').value='';request=null;
   // Enqueue acknowledgement is independent of transcript availability. A failed
   // refresh after acceptance must never present the question as unsent.
   try {
    const next=await read('/api/ask');if(token!==generation)return;paint(next);
    const thread=find('[data-ask-thread]');thread.scrollTop=thread.scrollHeight;
   }catch{if(token===generation)find('[data-ask-error]').textContent='Your question was sent. The conversation could not be refreshed; reopen Ask to check its answer.';}
  }catch(e){if(token===generation)find('[data-ask-error]').textContent=e.message+' Your words are kept here. If the connection dropped, reopen Ask to check before sending again.';}
  finally{if(token===generation){sending=false;paint(view);find('textarea').focus();}}
 }
 function close(){open=false;generation++;stream?.close();stream=null;panel.classList.remove('ask-panel');sending=false;request=null;view={};}
 return {
  get isOpen(){return open;}, close,
  async open(input) {
   if(isDemo())return;
   close();open=true;const token=generation;context=input.context;
   show(askSheet(input.about),'Ask the desk');panel.classList.add('ask-panel');
   find('[data-ask-form]').addEventListener('submit',e=>{e.preventDefault();void submit();});
   find('[data-ask-suggest]').addEventListener('click',()=>{find('textarea').value='What changes your view?';find('textarea').focus();});
   find('textarea').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();void submit();}});
   try {
    const next=await read('/api/ask');if(token!==generation)return;paint(next);
    if(input.answer){find('textarea').value=input.answer;await submit();}
    if(token!==generation)return;
    if(next.configured===false)return;
    stream=new EventSource('/api/ask/events');
    stream.onmessage=e=>{if(token===generation)try{paint(JSON.parse(e.data));}catch{}};
    stream.onerror=()=>{if(token!==generation)return;find('[data-ask-status]').textContent='Connection interrupted. Reconnecting to your conversation…';void fetch('/auth/session',{cache:'no-store'}).then(r=>{if(r.status===401||r.status===403)unauthorized();}).catch(()=>{});};
    find('textarea').focus();
   }catch(e){if(token===generation)find('[data-ask-status]').textContent=e.message;}
  },
 };
}
