// Futures and coins have no issuer; their rows read as the market they follow.
// Short futures names stay distinct from the funds ("Nasdaq 100 fund") when a narrow column cuts them.
const MARKET_NAMES:Record<string,string>={"NQ=F":"Nasdaq futures","ES=F":"S&P futures","YM=F":"Dow futures","RTY=F":"Russell futures",
  "CL=F":"Oil (US)","BZ=F":"Oil, Brent","NG=F":"Natural gas","GC=F":"Gold","SI=F":"Silver","HG=F":"Copper","BTC-USD":"Bitcoin","ETH-USD":"Ether","ZEC-USD":"Zcash","SOL-USD":"Solana"};
export const marketName=(s:string)=>MARKET_NAMES[s]??/^([A-Z0-9]{2,6})-USD$/.exec(s)?.[1]??null;
/** Filings give capitals with a legal suffix ("ACME INC."); the page shows the plain name ("Acme"). */
export function issuerName(n:string) {
  let plain=n.trim();
  for(let before="";before!==plain;)before=plain,plain=plain.replace(/[,\s]+(?:INC|CORP|CORPORATION|LTD|LIMITED|PLC|CO|N\.V|S\.A|SE|AG|HOLDINGS)\.?$/i,"").trim();
  return plain!==n.trim()&&!/[a-z]/.test(plain)?plain.split(/\s+/).map(w=>w.length<=3?w:w[0]+w.slice(1).toLowerCase()).join(" "):n;
}
