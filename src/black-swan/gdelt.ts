import type { Source, WatchConfig } from "./config";
import { DAY, headline, type Signal } from "./model";

export const GDELT_ATTRIBUTION="However, any use or redistribution of the data must include a citation to the GDELT Project and a link to this website (https://www.gdeltproject.org/).";

// DOC 2.0: https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/
// Ten-minute scheduled polls rotate the three branches: each gets a 40-minute
// window for its 30-minute rotation plus 10 minutes of overlap. No nested ORs.
export function gdeltBranch(now:number){return ["institution-incident","market-halt","confirmed-disruption"][Math.floor(now/(10*60000))%3]!;}
export function gdeltUrl(source:Source,c:WatchConfig,now:number){
  const group=(words:string[])=>`(${[...new Set(words.map(w=>w.replace(/["\\]/g," ").trim()).filter(Boolean))].map(w=>`"${w}"`).join(" OR ")})`;
  const groups=gdeltBranch(now)==="market-halt"?[c.words.marketHalt]:gdeltBranch(now)==="confirmed-disruption"?[c.words.geopolitical,c.words.confirmedDisruption]:[c.words.institution,c.words.incident];
  if(groups.some(words=>!words.length))throw new Error("GDELT query words are missing");
  const url=new URL(source.url!);
  url.search=new URLSearchParams({query:groups.map(group).join(" "),mode:"artlist",format:"json",timespan:"40min",maxrecords:"250",sort:"datedesc"}).toString();
  return url.href;
}

export function gdeltSignals(raw:string,source:Source,c:WatchConfig,now:number):{signals:Signal[];articleCount:number}{
  const body=JSON.parse(raw);
  if(!body||!Array.isArray(body.articles))throw new Error("Invalid GDELT article list");
  const signals:Signal[]=[],seen=new Set<string>();let articleCount=0;
  for(const article of body.articles){
    if(!article||typeof article.title!=="string"||!article.title.trim()||typeof article.url!=="string"||typeof article.seendate!=="string")continue;
    let link:URL;try{link=new URL(article.url);}catch{continue;}
    if(!["http:","https:"].includes(link.protocol)||link.username||link.password||seen.has(link.href))continue;
    const stamp=article.seendate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,"$1-$2-$3T$4:$5:$6Z"),at=Date.parse(stamp);
    if(!Number.isFinite(at)||now-at<0||now-at>=DAY)continue;
    seen.add(link.href);articleCount++;
    // seendate is when GDELT saw the article, not an issuer's confirmation or
    // the article's publication time. Never treat the full-text query as proof
    // that the matching words occur together in the returned headline.
    signals.push(...headline(source.id,article.title,"",link.href,new Date(at).toISOString(),c).map(s=>({...s,attribution:GDELT_ATTRIBUTION,detail:`${s.detail} GDELT first-seen time; this headline needs confirmation.`})));
  }
  return {signals,articleCount};
}
