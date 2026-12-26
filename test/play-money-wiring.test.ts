import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";

const now = "2026-10-23T15:00:00.000Z";
async function probe(body: string) {
  const root = mkdtempSync(join(tmpdir(), "desk-play-wiring-"));
  try {
    for (const dir of ["account-readings", "notes", "ideas", "sources"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json", ibkr: { account: "SYNTHETIC" }, omlDir: "sources", marketdata: { dailyBudget: 0 }, coplora: { url: "https://board.example" } }));
    writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: {} }));
    initAgreements(root, {
      ...emptyAgreementsStore(now),
      labels: [{ symbol: "AAA", tag: "owner", label: "trade", call: "Trade." }],
      pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    }, { actor: "test", source: "test", ownerWords: "Seed labels and pots", now });
    writeFileSync(join(root, "account-readings", now.replaceAll(":", "-") + ".json"), JSON.stringify({ account: "SYNTHETIC", fetchedAt: now, accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 5000, fx: {},
      positions: [{ symbol: "AAA", secType: "STK", currency: "EUR", quantity: 10, marketPrice: 52, marketValue: 520, avgCost: 50, unrealizedPnl: 20 }], fills: [] }));
    const child = Bun.spawn([process.execPath, "-e", `
      const fixedNow=Date.parse(${JSON.stringify(now)}), NativeDate=Date;
      globalThis.Date=new Proxy(NativeDate,{construct:(target,args)=>Reflect.construct(target,args.length?args:[fixedNow]),get:(target,key)=>key==="now"?()=>fixedNow:Reflect.get(target,key)});
      globalThis.fetch=()=>{throw new Error("No network in fixture");};
      const {withCachedData}=await import("./src/data/access");
      const root=process.env.DESK_DATA_DIR;
      ${body}
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: join(root, "sources") }, stdout: "pipe", stderr: "pipe" });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0); return JSON.parse(output);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("the account tool exposes the pot line from the same saved account reading", async () => {
  const result = await probe(`
    const {account}=await import("./src/tools");
    const a=await withCachedData(()=>account({}));
    console.log(JSON.stringify({asOf:a.asOf,playMoney:a.playMoney}));
  `);
  expect(result.asOf).toBe(now); expect(result.playMoney.asOf).toBe(now);
  expect(result.playMoney.text).toBe("Play money: 5.2% of 12%; 6.8 percentage points room; 20% line; within.");
  expect(result.playMoney.usedPct).toBe(5.2);
});

test("the real five-minute job wires the play warning through the breadth owner transport", async () => {
  const result = await probe(`
    const {readFileSync,writeFileSync}=await import("node:fs");
    const file=root+"/account-readings/2026-10-23T15-00-00.000Z.json";
    const s=JSON.parse(readFileSync(file,"utf8"));s.positions[0].marketValue=2080;writeFileSync(file,JSON.stringify(s));
    const {runLevelWatches}=await import("./scripts/level-watch");
    const calls=[], processCall=async(command,input)=>{calls.push({command:command.map(x=>x.split("/").at(-1)),text:input});return {code:0,text:JSON.stringify({status:200,replyLink:true})};};
    const r=await withCachedData(()=>runLevelWatches({root,bookRoot:root+"/book",now:fixedNow,signal:new AbortController().signal,
      lead:"https://board.example/hosts/example/claude/11111111-1111-4111-8111-111111111111",adapter:"fixture-adapter.ts"},processCall));
    const {composeWatchers,readWatchSources}=await import("./src/web/watchers");
    writeFileSync(root+"/watchers-schedule.json",JSON.stringify({watchers:[{key:"price-lines",label:"Price lines",cadence:"every 5 minutes",timing:null}]}));
    const sources=await withCachedData(()=>readWatchSources(root,fixedNow,[]));
    console.log(JSON.stringify({calls,playMoney:r.playMoney,sourceReading:sources.playMoney.reading}));
  `);
  expect(result.calls, JSON.stringify(result.playMoney)).toHaveLength(1); expect(result.calls[0].command).toContain("telegram-send.ts");
  expect(result.calls[0].text).toContain("20.8% of your 12% after gains");
  expect(result.playMoney.reading.usedPct).toBe(20.8); expect(result.sourceReading.usedPct).toBe(20.8);
});
