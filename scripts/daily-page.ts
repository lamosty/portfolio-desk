import { collectDailyPage } from "../src/data/daily-page";
import { readPageHand, writePageFile } from "../src/data/page-file";
import { HandError, renderDailyPage, validateDailyHand, emptyDailyPage } from "../src/daily-page";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--hand" || args[2] !== "--out" || !args[1] || !args[3]) {
    console.error("Usage: bun scripts/daily-page.ts --hand <file.json> --out <file.html>"); return 1;
  }
  let hand;
  try { hand = validateDailyHand(readPageHand(args[1])); }
  catch (e) { console.error(e instanceof HandError ? e.message : "Hand file could not be read as JSON."); return 1; }
  let data;
  try { data = await collectDailyPage(new Date().toISOString(), hand); }
  catch (e) { if (e instanceof HandError) { console.error(e.message); return 1; } data = emptyDailyPage(); }
  try { console.log(writePageFile(args[3], renderDailyPage(data, hand))); return 0; }
  catch (e) { console.error(e instanceof HandError ? e.message : "Daily page could not be written; check the output path and permissions."); return 1; }
}
process.exitCode = await main();
