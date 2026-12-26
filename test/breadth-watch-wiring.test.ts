import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgreementsStore, initAgreements, type AgreementsStore } from "../src/agreements";

/** Run the real script wiring and market implementation in an isolated process; only the
 * notification subprocess and unrelated crypto source are replaced. No installed adapter runs. */
async function probe(above: number, body: string, withPriceLine = false, extraLines: Array<{ symbol: string; op: "below" | "above" | "dropPct" | "risePct"; level: number; basis: "touch" | "close"; note: string; phone?: false }> = []) {
  const root = mkdtempSync(join(tmpdir(), "desk-breadth-wiring-"));
  try {
    const histories = join(root, "market-history"); mkdirSync(histories);
    writeFileSync(join(root, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json", omlDir: "legacy", coplora: { url: "https://board.example" } }));
    const members = Array.from({ length: 100 }, (_, i) => `S${i}`);
    writeFileSync(join(root, "universes.json"), JSON.stringify({ universes: { basket: members, _hidden: ["HIDDEN"], inverse: ["INV"] } }));
    const dates = [...Array.from({ length: 50 }, (_, i) => new Date(Date.parse("2026-10-22") - (49 - i) * 864e5).toISOString().slice(0, 10)), "2026-10-23", "2026-10-26"];
    for (const [i, symbol] of [...members, "BENCH"].entries()) {
      const rows = dates.map((date, j) => ({ date, close: j < 49 ? 100 : i < above ? 101 + j : 99 - j }));
      rows.push({ date: "2026-10-27", close: 10, complete: false } as typeof rows[number]);
      writeFileSync(join(histories, `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: rows } }));
    }
    const levels: AgreementsStore["levels"] = withPriceLine
      ? [{ symbol: "BTC-USD", op: "below" as const, level: 105, basis: "touch" as const, note: "Bitcoin test line" }, ...extraLines].map((r, i) => ({
          id: `lvl-${i}`, tag: "owner" as const, kind: "alert" as const, ...r,
        }))
      : [];
    initAgreements(root, { ...emptyAgreementsStore("2026-10-23T12:00:00Z"), levels }, { actor: "test", source: "test", ownerWords: "Seed breadth test agreements", now: "2026-10-23T12:00:00Z" });
    const child = Bun.spawn([process.execPath, "-e", `
      import {mock} from "bun:test";
      import {withCachedData} from "./src/data/access";
      const fixedNow=Date.parse("2026-10-23T15:00:00Z"), NativeDate=Date;
      globalThis.Date=new Proxy(NativeDate,{construct:(target,args)=>Reflect.construct(target,args.length?args:[fixedNow]),get:(target,key)=>key==="now"?()=>fixedNow:Reflect.get(target,key)});
      globalThis.fetch=()=>{throw new Error("Network forbidden");};
      // A module mock replaces every export, so it must name each one the server imports.
      mock.module("./src/data/crypto",()=>({cryptoMarket:async()=>({offline:true}),cryptoSpot:async()=>({unavailable:true,source:"test",error:"offline"})}));
      const root=process.env.DESK_DATA_DIR;
      ${body}
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: join(root, "legacy") }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return JSON.parse(output);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const leadLink = "https://board.example/hosts/example/claude/11111111-1111-4111-8111-111111111111";
const triageLink = "https://board.example/hosts/example/codex/22222222-2222-4222-8222-222222222222";
const pollWiring = (triage?: string) => `
  const {runLevelWatches}=await import("./scripts/level-watch");
  const {notifyEventLead,notifyLevelLead}=await import("./src/level-notify");
  const calls=[];
  const transport=async(command,input,signal)=>{
    if(command.some(arg=>arg.endsWith("telegram-send.ts"))){calls.push({channel:"telegram",text:input});return {code:0,text:JSON.stringify({status:200,replyLink:true})};}
    const payload=JSON.parse(input);
    const notify=payload.kind==="event"?notifyEventLead:notifyLevelLead;
    const state=await notify(payload.lead,payload.text,signal,async(_name,args)=>{calls.push({channel:"lead",kind:payload.kind??null,to:payload.lead,text:args.text});return {ok:true};});
    return {code:0,text:JSON.stringify({state})};
  };
  const result=await withCachedData(()=>runLevelWatches({root,now:fixedNow,signal:new AbortController().signal,
    lead:${JSON.stringify(leadLink)},${triage ? `triage:${JSON.stringify(triage)},` : ""}adapter:"fixture-adapter.ts",quote:async()=>({price:100,at:fixedNow})},transport));
  console.log(JSON.stringify({calls,breadth:result.breadth}));
`;

test("the level job's 33% wiring uses the event adapter header and sends no owner message", async () => {
  const result = await probe(33, pollWiring());
  expect(result.breadth).toMatchObject({ day: "2026-10-22", reading: 33, status: "early note sent" });
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0]).toMatchObject({ channel: "lead", kind: "event", to: leadLink });
  expect(result.calls[0].text).toContain("do not send a phone notification");
  expect(result.calls[0].text).toContain("33% of US stocks");
  expect(result.calls[0].text).not.toContain("answer the owner");
});

test("breadth owner alerts retain Telegram while ordinary price lines retain their agreed-alarm transport", async () => {
  const result = await probe(30, pollWiring(), true);
  expect(result.breadth.status).toBe("alert sent");
  const owner = result.calls.filter((c: any) => c.channel === "telegram");
  expect(owner).toHaveLength(2);
  expect(owner.some((c: any) => c.text.includes("30% of US stocks"))).toBe(true);
  expect(owner.some((c: any) => c.text.startsWith("Bitcoin at 100, below the 105 line"))).toBe(true);
  const lead = result.calls.filter((c: any) => c.channel === "lead");
  expect(lead).toHaveLength(2);
  expect(lead.find((c: any) => c.text.includes("washout alert at 30%"))).toMatchObject({ kind: "event" });
  expect(lead.find((c: any) => c.text.includes("Bitcoin test line"))).toMatchObject({ kind: null });
  expect(lead.find((c: any) => c.text.includes("Bitcoin test line")).text).toContain("Agreed Book level alarm");
});

test("with a triage link the breadth note goes there and the agreed Book level alarm stays with the lead", async () => {
  const result = await probe(30, pollWiring(triageLink), true);
  const lead = result.calls.filter((c: any) => c.channel === "lead");
  expect(lead).toHaveLength(2);
  expect(lead.find((c: any) => c.text.includes("washout alert at 30%"))).toMatchObject({ kind: "event", to: triageLink });
  expect(lead.find((c: any) => c.text.includes("Bitcoin test line"))).toMatchObject({ kind: null, to: leadLink });
});

for (const triage of [undefined, triageLink]) {
  test(`a lead-only price line reaches the lead under the event header and never the phone${triage ? ", also with a triage link" : ""}`, async () => {
    const result = await probe(40, pollWiring(triage), true, [{ symbol: "BTC-USD", op: "below", level: 110, basis: "touch", note: "Bitcoin lead-only line", phone: false }]);
    const owner = result.calls.filter((c: any) => c.channel === "telegram");
    expect(owner).toHaveLength(1);
    expect(owner[0].text).toStartWith("Bitcoin at 100, below the 105 line");
    const lead = result.calls.filter((c: any) => c.channel === "lead");
    expect(lead).toHaveLength(2);
    expect(lead.find((c: any) => c.text.includes("Bitcoin lead-only line"))).toMatchObject({ kind: "event", to: leadLink });
    expect(lead.find((c: any) => c.text.includes("Bitcoin lead-only line")).text).toContain("do not send a phone notification");
    expect(lead.find((c: any) => c.text.includes("Bitcoin test line"))).toMatchObject({ kind: null, to: leadLink });
  });
}

test("actual market output retains complete current and future dates while only the watcher cuts them off", async () => {
  const result = await probe(40, `
    const {market}=await import("./src/tools");
    const {breadthHistory,deskBreadthSource}=await import("./src/calc/breadth");
    const {bars}=await import("./src/data/bars");
    const {runBreadthPoll}=await import("./src/breadth-watch");
    const source=withCachedData(()=>deskBreadthSource());
    const old=withCachedData(()=>breadthHistory(source.members,source.readHistories(),bars("BENCH").map(b=>b.date),20));
    const actual=await withCachedData(()=>market({detail:true}));
    const watch=await withCachedData(()=>runBreadthPoll({root,now:fixedNow,signal:new AbortController().signal,dryRun:true,send:async()=>{throw new Error("Send forbidden");}}));
    console.log(JSON.stringify({actual:actual.breadth,old,watch}));
  `);
  expect(result.actual.latest.asOf).toBe("2026-10-26");
  expect(result.actual.history.map((r: any) => r.asOf)).toContain("2026-10-23");
  // Oct 26 is past the latest completed session (Oct 22), so its percentage is withheld.
  expect(result.actual.latest).toEqual({ ...result.old.latest, pctAbove50d: null });
  expect(result.actual.pctAbove50dUnknown).toContain("not the latest completed session (2026-10-22)");
  expect(result.actual.history).toEqual(result.old.history);
  expect(result.actual.comparison).toEqual(result.old.comparison);
  expect(result.actual.comparisons).toEqual(result.old.comparisons);
  expect(result.actual.returnedSessions).toBe(result.old.returnedSessions);
  expect(result.watch).toMatchObject({ day: "2026-10-22", reading: 40, status: "watching" });
});
