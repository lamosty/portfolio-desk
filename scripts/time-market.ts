// No HTTP server, provider refresh, credentials, or account contents in the output.
import * as tools from '../src/tools';
import { withCachedData } from '../src/data/access';
import { bars, historyBars } from '../src/data/bars';
import { loadThemes } from '../src/calc/themes';
import { breadthHistory } from '../src/calc/breadth';
import { config } from '../src/config';
import { marketPanelData, marketStrengthData } from '../src/web/market-data';
import { loadThemeStrengthMemberships } from '../src/data/theme-strength-membership';
import { expect } from 'bun:test';
let externalRequests=0;
globalThis.fetch=(async()=>{externalRequests++;throw Error('Network forbidden in timing probe');}) as unknown as typeof fetch;
import { marketBookData } from '../src/web/pages-data';
const timings: Record<string, number> = {};
async function timed<T>(name: string, fn: () => T | Promise<T>) {
  const start = performance.now(); const result = await withCachedData(fn);
  timings[name] = Math.round((performance.now() - start) * 10) / 10; return result;
}
const market = await timed('market', () => tools.market({breadthSessions:20,detail:true}));
const sectors = await timed('sectors', () => tools.sectors({offset:0,limit:Number.MAX_SAFE_INTEGER}));
await timed('macro', () => tools.macro({}));
await timed('market-book', marketBookData);
const strength = await timed('theme-strength', () => tools.themeStrengthTool({view:'current',limit:100}));
await timed('panel/market (repeat, warm bars)', async () => {
  const [market,sectors,macro] = await Promise.all([tools.market({breadthSessions:20,detail:true}),tools.sectors({offset:0,limit:Number.MAX_SAFE_INTEGER}),tools.macro({})]);
  return {market:{...market,rows:market.rows.map(r=>({...r,closes30:bars(r.symbol).slice(-30).map(({date,close})=>({date,close}))}))},sectors,macro};
});
const members = [...new Set(Object.entries(loadThemes().universes).filter(([k])=>!k.startsWith('_')&&k!=='inverse').flatMap(([,xs])=>xs))];
const histories = await timed('bar lookups (warm)',()=>new Map(members.map(s=>[s,bars(s)])));
await timed('breadth 20 sessions (CPU only)',()=>breadthHistory(members,histories,bars(config().benchmark).map(b=>b.date),20));
const rawMembers = [...new Set(loadThemeStrengthMemberships().baskets.flatMap(b=>b.members.flatMap(m=>m.symbol?[m.symbol]:[])))];
await timed('theme-strength raw history reads',()=>rawMembers.map(s=>historyBars(s)));
const panel = await timed('panel/market cache warm-up',()=>marketPanelData(tools));
const cachedStrength = await timed('theme-strength cache warm-up',()=>marketStrengthData(tools,{view:'current',limit:100}));
const json = (value: unknown)=>JSON.parse(JSON.stringify(value));
expect(json(panel.market)).toEqual(json({...market,rows:market.rows.map(r=>({...r,closes30:bars(r.symbol).slice(-30).map(({date,close})=>({date,close}))}))}));
expect(json(panel.sectors)).toEqual(json(sectors));
expect(json(cachedStrength)).toEqual(json(strength));
await timed('panel/market cached',()=>marketPanelData(tools));
await timed('theme-strength cached',()=>marketStrengthData(tools,{view:'current',limit:100}));
await timed('market-book repeat',marketBookData);
expect(externalRequests).toBe(0);
console.log(JSON.stringify({lastSession:market.lastSession,members:members.length,themeStrengthMembers:rawMembers.length,identical:true,externalRequests,timings},null,2));
