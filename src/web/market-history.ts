import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, ownTerms } from '../config';
import type { Bar } from '../data/bars';

// Free Yahoo histories live apart from authoritative equity bars: never splice a
// futures roll series into a fund's adjusted history or assume a US holiday calendar.
export const realHistoryDir = () => join(config().dataDir, 'cache', 'market-real');
const file = (symbol: string) => join(realHistoryDir(), `${encodeURIComponent(symbol)}.json`);
// Currency files saved before currencyCloses (src/data/real-levels.ts) hold each rate under the next
// weekday's date. Files dated the right way say so; one without the mark reads as missing until it is
// fetched again. Both writers of `=X` rows take them from currencyCloses.
const CURRENCY_CLOSES = 'next-open';
const closesMark = (symbol: string) => symbol.endsWith('=X') ? { closes: CURRENCY_CLOSES } : {};
export function realHistory(symbol: string): {symbol:string;currency:string;fetchedDay:string;bars:Bar[]} | undefined {
 try {
  const data=JSON.parse(readFileSync(file(symbol),'utf8'));
  // Demo files in this folder are synthetic throughout. A mixed history is
  // withheld as a whole to avoid silently joining dissimilar series.
  if (!ownTerms("yahoo") && !(Array.isArray(data.bars) && data.bars.length
      && data.bars.every((b: Bar) => b?.provenance?.source === "synthetic"))) return;
  return data.symbol===symbol&&(!symbol.endsWith('=X')||data.closes===CURRENCY_CLOSES)?data:undefined; } catch { return; }
}
/** The saved file's contents, shared with the demo data so both carry the currency mark. */
export const realHistoryFile = (symbol:string,currency:string,rows:Bar[],fetchedDay:string) => ({symbol,currency,bars:rows,fetchedDay,...closesMark(symbol)});
export function saveRealHistory(symbol:string,currency:string,rows:Bar[],fetchedDay:string) {
 mkdirSync(realHistoryDir(),{recursive:true});writeFileSync(file(symbol),JSON.stringify(realHistoryFile(symbol,currency,rows,fetchedDay)));
}
