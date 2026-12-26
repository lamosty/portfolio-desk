// One identity vocabulary for headlines, status providers and episode joins.
export const aliases:Record<string,string[]>={
  aws:["AWS","Amazon Web Services"],azure:["Azure","Microsoft Azure"],google:["Google Cloud","GCP"],cloudflare:["Cloudflare"],coinbase:["Coinbase","coinbase-status"],kraken:["Kraken","kraken-status"],
  jpmorgan:["JPMorgan","JP Morgan","J.P. Morgan","JPMorgan Chase"],"bank of america":["Bank of America","BofA"],"goldman sachs":["Goldman Sachs"],citigroup:["Citigroup","Citibank","Citi"],"deutsche bank":["Deutsche Bank"],ubs:["UBS"],"credit suisse":["Credit Suisse"],"wells fargo":["Wells Fargo"],hsbc:["HSBC"],barclays:["Barclays"],"morgan stanley":["Morgan Stanley"],visa:["Visa"],mastercard:["Mastercard","Master Card"],amex:["American Express","Amex"],swift:["SWIFT"],fedwire:["Fedwire"],nasdaq:["Nasdaq"],nyse:["NYSE"],jpx:["JPX"],
};
const escaped=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
export function namedEntities(text:string){return Object.entries(aliases).filter(([,names])=>names.some(n=>new RegExp(`\\b${escaped(n)}\\b`,"i").test(text))).map(([key])=>key);}
export function providerIdentity(source:string){return Object.entries(aliases).find(([key,names])=>key===source||names.some(n=>n.toLowerCase()===source.toLowerCase()))?.[0];}

export function episodeSignals(signals:import("./model").Signal[],state?:import("./model").State){
  // Native incident keys are the anchors. Even two incidents affecting the same
  // provider and service are separate; ambiguous headlines keep their own story.
  const incidents=new Map<string,{provider:string;services:string[]}>();
  for(const s of signals)if(!s.key.startsWith("headline:")){
    const provider=providerIdentity(s.source);
    if(provider)incidents.set(s.nativeKey??s.key,{provider,services:s.services});
  }
  for(const [key,m] of Object.entries(state?.stories??{}))if(!m.recovered&&!key.startsWith("headline:")&&m.statusKeys?.some(s=>s.key===key)&&!incidents.has(key)){
    const provider=m.sources.map(providerIdentity).find(Boolean);
    if(provider)incidents.set(key,{provider,services:m.services});
  }
  return signals.map(s=>{
    const provider=providerIdentity(s.source)??(s.key.startsWith("headline:")?s.institutions?.map(providerIdentity).find(Boolean):undefined);
    if(!provider)return s;
    const day=(s.openedAt??s.time).slice(0,10),type=/cyber|hack|ransom/i.test(s.key+" "+s.title)?"cyber":"outage";
    const official=!s.key.startsWith("headline:");
    if(official)return {...s,key:s.nativeKey??s.key,nativeKey:s.nativeKey??s.key,providers:[provider],institutions:[provider]};
    const text=`${s.title} ${s.detail}`.toLowerCase();
    const matches=[...incidents].filter(([,i])=>i.provider===provider&&i.services.some(service=>{
      const name=service.trim().toLowerCase();
      return name&&!['outage','cyber','halt'].includes(name)&&(s.services.some(v=>v.toLowerCase()===name)||new RegExp(`\\b${escaped(name)}\\b`,"i").test(text));
    }));
    if(matches.length===1)return {...s,key:matches[0]![0],providers:[provider],institutions:[provider],services:matches[0]![1].services.filter(service=>s.services.some(v=>v.toLowerCase()===service.toLowerCase())||new RegExp(`\\b${escaped(service)}\\b`,"i").test(text))};
    const prefix=`headline:${provider}:${type}:`,sameDay=prefix+day;
    // A continuing news story does not become a new episode at midnight.
    const prior=!official&&state?Object.entries(state.stories).filter(([key,m])=>key.startsWith(prefix)&&!m.recovered).sort((a,b)=>b[1].firstAt-a[1].firstAt).find(([key])=>key===sameDay)??Object.entries(state.stories).filter(([key,m])=>key.startsWith(prefix)&&!m.recovered).sort((a,b)=>b[1].firstAt-a[1].firstAt)[0]:undefined;
    return {...s,key:prior?.[0]??sameDay,nativeKey:undefined,providers:[provider],services:[],institutions:[provider]};
  });
}
