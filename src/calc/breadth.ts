import { bars, type Bar } from "../data/bars";
import { config } from "../config";
import { loadThemes } from "./themes";

/** The market tool and washout watch share membership and the stored benchmark calendar.
 * Histories are lazy so a five-minute poll can skip an already evaluated close. */
export function deskBreadthSource() {
  const members = [...new Set(Object.entries(loadThemes().universes)
    .filter(([key]) => !key.startsWith("_") && key !== "inverse").flatMap(([, symbols]) => symbols))];
  const dates = bars(config().benchmark).map(b => b.date);
  return { members, dates, readHistories: () => new Map(members.map(symbol => [symbol, bars(symbol)])) };
}

export const MIN_BREADTH_COVERAGE = .95;

/** A 50-day breadth percentage may be stated as current only for the latest completed US
 * session at full coverage. Otherwise it is unknown, with its session date and covered of members. */
export function currentBreadth50d(asOf: string | null | undefined, pct: number | null | undefined, covered: number, members: number, latestSession: string) {
  const known = typeof pct === "number" && asOf === latestSession && members > 0 && covered / members >= MIN_BREADTH_COVERAGE;
  return { asOf: asOf ?? null, latestSession, covered, members, pctAbove50d: known ? pct : null,
    ...(known ? {} : { unknown: asOf !== latestSession
      ? `Unknown: the newest breadth close is ${asOf ?? "missing"}, not the latest completed session (${latestSession}); ${covered} of ${members} stocks covered.`
      : `Unknown: ${covered} of ${members} stocks covered at the ${asOf} close; at least ${MIN_BREADTH_COVERAGE * 100}% is required.` }) };
}

/** Raw breadth on exact benchmark sessions; the current themed basket is restated historically. */
export function breadthHistory(members: string[], histories: Map<string, Bar[]>, dates: string[], requestedSessions = 20, min50dCoverage = MIN_BREADTH_COVERAGE) {
  if (!Number.isInteger(requestedSessions) || requestedSessions < 1 || requestedSessions > 120) throw new Error("breadthSessions must be an integer from 1 to 120.");
  if (!Number.isFinite(min50dCoverage) || min50dCoverage < 0 || min50dCoverage > 1) throw new Error("min50dCoverage must be between 0 and 1.");
  const sessions = [...new Set(dates)].sort(), unique = [...new Set(members)];
  // A smaller eligible basket cannot silently stand in for the full universe.
  // Keep literal counts even when a percentage/verdict is withheld.
  const enough50d = (covered: number) => covered > 0 && covered >= unique.length * min50dCoverage;
  const indexed = unique.map((symbol) => {
    const byDate = new Map((histories.get(symbol) ?? []).filter(b => b.complete !== false).map((b) => [b.date, b.close]));
    const values = sessions.map((d) => { const c = byDate.get(d); return typeof c === "number" && Number.isFinite(c) && c > 0 ? c : undefined; });
    const counts = [0];
    for (const c of values) counts.push(counts.at(-1)! + (c === undefined ? 0 : 1));
    return { symbol, values, counts };
  });
  const history = sessions.slice(-requestedSessions).map((asOf, offset) => {
    const end = Math.max(0, sessions.length - requestedSessions) + offset;
    let advancing = 0, declining = 0, unchanged = 0, changeDenominator = 0;
    let above50d = 0, above50dDenominator = 0, above200d = 0, above200dDenominator = 0;
    let newHighs252d = 0, newLows252d = 0, highLowDenominator = 0;
    for (const b of indexed) {
      const close = b.values[end], before = b.values[end - 1];
      if (close === undefined) continue;
      if (before !== undefined) { changeDenominator++; if (close > before) advancing++; else if (close < before) declining++; else unchanged++; }
      const complete = (n: number) => end >= n - 1 && b.counts[end + 1]! - b.counts[end + 1 - n]! === n;
      const above = (n: number) => {
        // Prefix subtraction can turn an exact SMA tie into "above". Sum only
        // the dated window, with compensation, and compare before division.
        let sum = 0, correction = 0;
        for (let i = end + 1 - n; i <= end; i++) {
          const value = b.values[i]! - correction, next = sum + value;
          correction = (next - sum) - value; sum = next;
        }
        return close * n > sum;
      };
      if (complete(50)) { above50dDenominator++; if (above(50)) above50d++; }
      if (complete(200)) { above200dDenominator++; if (above(200)) above200d++; }
      // A NEW record strictly exceeds the preceding 252 session closes; ties are not new.
      if (complete(253)) {
        highLowDenominator++;
        const prior = b.values.slice(end - 252, end) as number[];
        if (close > Math.max(...prior)) newHighs252d++;
        if (close < Math.min(...prior)) newLows252d++;
      }
    }
    const pct = (n: number, denominator: number) => denominator ? Math.round(n / denominator * 100_000) / 1000 : null;
    return { asOf, from: sessions[end - 1] ?? null,
      coverage50d: { covered: above50dDenominator, members: unique.length, fraction: unique.length ? above50dDenominator / unique.length : 0,
        minimumFraction: min50dCoverage, sufficient: enough50d(above50dDenominator) },
      washout: enough50d(above50dDenominator) ? (above50d / above50dDenominator <= .30 ? "at-or-below-30" : "above-30") : "unavailable",
      advancing, declining, unchanged, changeDenominator,
      above50d, above50dDenominator, pctAbove50d: enough50d(above50dDenominator) ? pct(above50d, above50dDenominator) : null,
      above200d, above200dDenominator, pctAbove200d: pct(above200d, above200dDenominator),
      newHighs252d, newLows252d, highLowDenominator };
  });
  const pct = (count: number, covered: number) => covered ? Math.round(count / covered * 100_000) / 1000 : null;
  const comparisons = history.map(row => {
    const end = sessions.indexOf(row.asOf);
    const sma = (n: number) => {
      const eligible = (b: typeof indexed[number], i: number) => i >= n - 1 && b.counts[i + 1]! - b.counts[i + 1 - n]! === n;
      const current = indexed.filter(b => eligible(b, end)), previous = indexed.filter(b => eligible(b, end - 1));
      const shared = current.filter(b => eligible(b, end - 1));
      const above = (b: typeof indexed[number], i: number) => {
        let sum = 0, correction = 0;
        for (let j = i + 1 - n; j <= i; j++) {
          const v = b.values[j]! - correction, next = sum + v; correction = (next - sum) - v; sum = next;
        }
        return b.values[i]! * n > sum;
      };
      const previousAbove = shared.filter(b => above(b, end - 1)).length, currentAbove = shared.filter(b => above(b, end)).length;
      const qualified = n !== 50 || enough50d(shared.length);
      const previousPct = qualified ? pct(previousAbove, shared.length) : null, currentPct = qualified ? pct(currentAbove, shared.length) : null;
      return { previousCovered: previous.length, currentCovered: current.length, sharedCovered: shared.length,
        lostCoverage: previous.length - shared.length, gainedCoverage: current.length - shared.length,
        previousAbove, currentAbove, previousPct, currentPct,
        changePercentagePoints: previousPct === null || currentPct === null ? null : Math.round((currentPct - previousPct) * 1000) / 1000 };
    };
    return { from: row.from, asOf: row.asOf, above50d: sma(50), above200d: sma(200) };
  });
  return { universe: "desk themed universe, not an exchange-wide board", universeMembers: unique.length,
    membershipBasis: "Current membership restated across the history; not a point-in-time constituent record.",
    minimum50dCoverage: min50dCoverage,
    excluded50d: indexed.flatMap(b => {
      const end = sessions.length, start = Math.max(0, end - 50), missingDates = sessions.slice(start).filter((_, i) => b.values[start + i] === undefined);
      return end < 50 || missingDates.length ? [{ symbol: b.symbol, missingDates, insufficientCalendar: end < 50 }] : [];
    }),
    requestedSessions, returnedSessions: history.length, latest: history.at(-1) ?? null, history,
    comparison: comparisons.at(-1) ?? null, comparisons,
    method: "Local complete closing prices on the benchmark calendar. Comparisons use only stocks eligible on both named days, with previous/current/shared coverage and lost/gained counts. Raw history percentages have daily eligible denominators and must not be compared across changing samples. Daily direction requires both named closes. SMA50/200 include the current close and require every dated close in their window. " + (min50dCoverage ? `SMA50 percentages require at least ${min50dCoverage * 100}% of the universe, including the shared set for comparisons. ` : "") + "New 252-session closing highs/lows strictly exceed the prior 252 closes (253 required); ties are not new. Missing/gapped or partial dates are excluded, not filled. Percentages are null when their denominator is zero. No intraday highs/lows or provider calls." };
}

/** Six dated readings on paired eligible members; a changing sample never masquerades as a weekly change. */
export function breadthReadings(members:string[],histories:Map<string,Bar[]>,dates:string[]) {
 const required = new Set(members).size * MIN_BREADTH_COVERAGE;
 const sessions=[...new Set(dates)].sort(),end=sessions.length-1;
 const median=(xs:number[])=>{xs.sort((a,b)=>a-b);const m=xs.length>>1;return xs.length?xs.length%2?xs[m]!:(xs[m-1]!+xs[m]!)/2:null;};
 const series=[...new Set(members)].map(s=>{const by=new Map((histories.get(s)??[]).filter(b=>b.complete!==false).map(b=>[b.date,b.close]));return sessions.map(d=>by.get(d));});
 const metrics=(v:(number|undefined)[],i:number) => {
  const window=(n:number)=>{const xs=v.slice(i-n+1,i+1);return i>=n-1&&xs.length===n&&xs.every(x=>typeof x==='number'&&Number.isFinite(x)&&x>0)?xs as number[]:null;};
  const c=v[i],prev=v[i-1],w50=window(50),w200=window(200),year=window(253),w21=window(21),rsiWindow=window(Math.min(i+1,252));
  let rsi14:number|null=null;
  if(rsiWindow&&rsiWindow.length>=15){let gain=0,loss=0;for(let j=1;j<rsiWindow.length;j++){const d=rsiWindow[j]!-rsiWindow[j-1]!;if(j<=14){gain+=Math.max(d,0)/14;loss+=Math.max(-d,0)/14;}else{gain=(gain*13+Math.max(d,0))/14;loss=(loss*13+Math.max(-d,0))/14;}}rsi14=loss?100-100/(1+gain/loss):gain?100:50;}
  let volatility20d:number|null=null;
  if(w21){const returns=w21.slice(1).map((x,j)=>Math.log(x/w21[j]!)),mean=returns.reduce((a,b)=>a+b,0)/20;volatility20d=Math.sqrt(returns.reduce((a,b)=>a+(b-mean)**2,0)/19)*Math.sqrt(252)*100;}
  const year252=window(252),above=(xs:number[]|null)=>xs&&c!==undefined?(c>xs.reduce((a,b)=>a+b,0)/xs.length?100:0):null;
  return {pctUpLastSession:c!==undefined&&prev!==undefined?(c>prev?100:0):null,pctAbove50d:above(w50),pctAbove200d:above(w200),medianRsi14:rsi14,medianDistanceHigh252d:year252&&c!==undefined?(c/Math.max(...year252)-1)*100:null,medianVolatility20d:volatility20d,newHighs252d:year&&c!==undefined?(c>Math.max(...year.slice(0,-1))?1:0):null,newLows252d:year&&c!==undefined?(c<Math.min(...year.slice(0,-1))?1:0):null};
 };
 const pairs=series.map(v=>({now:metrics(v,end),before:metrics(v,end-5)}));
 const keys=['pctUpLastSession','pctAbove50d','pctAbove200d','medianRsi14','medianDistanceHigh252d','medianVolatility20d','newHighs252d','newLows252d'] as const;
 const readings=Object.fromEntries(keys.map(key=>{const paired=pairs.filter(p=>p.now[key]!==null&&p.before[key]!==null),current=pairs.flatMap(p=>p.now[key]===null?[]:[p.now[key]!]);const combine=(xs:number[])=>!xs.length?null:key.startsWith('median')?median(xs):key.startsWith('new')?xs.reduce((a,b)=>a+b,0):xs.reduce((a,b)=>a+b,0)/xs.length;
 const eligible=key!=="pctAbove50d"||paired.length>=required,now=eligible?combine(paired.map(p=>p.now[key]!)):null,previous=eligible?combine(paired.map(p=>p.before[key]!)):null;return [key,{value:key==="pctAbove50d"&&current.length<required?null:combine(current),previous,change1w:now===null||previous===null?null:now-previous,denominator:current.length,sharedDenominator:paired.length}];}));
 return {asOf:sessions[end]??null,weekFrom:sessions[end-5]??null,readings,method:'Weekly changes use only members eligible on both dates; current readings use all eligible current members. RSI is Wilder 14 on up to 252 aligned closes; yearly volatility is sample standard deviation of 20 log daily returns × √252. Closing highs/lows strictly exceed the prior 252 sessions.'};
}
