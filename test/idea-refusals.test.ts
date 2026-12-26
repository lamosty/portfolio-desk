import { useTelegramOwner } from "./fixtures/telegram-owner";
import { ownerInputWitnesses } from "../src/idea-journal";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeCheckPair } from "./fixtures/check-pair";

const terms = { symbol: "SYNA", action: "buy", thesis: "Synthetic business research.", price: 100, source: "interactive" };
const businessCase = { growth: "Growth slowed.", guidance: "Guidance fell.", resultsMustShow: "Renewed growth.", sale: "judges-company", why: "The business case weakened." };
const refusal = "Refused: a desk buy or add needs its check pair before it reaches the owner (missing: no check note; no review note; no reviewer verdict). Start a check writer and a separate reviewer, log this call with their notes as check and review and the reviewer's verdict, and tell the owner when they will hear. The owner's own picks (origin owner, including play-pot picks), holds and wild-bet tickets are logged without one.";

async function fixture(run: (ctx: { call: (args: object, error?: string) => Promise<any>; dir: string; pair: ReturnType<typeof writeCheckPair>; calendar: (rows: object[], error?: boolean) => void; count: () => number; client: Client }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "desk-refusals-"));
  const client = new Client({ name: "synthetic-refusals", version: "1" });
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNB", marketdata: { dailyBudget: 0 }, wildBets: { monthlyUsd: 100, ownerUsd: 50, deskUsd: 50, maxTicketUsd: 50 } }));
    const pair = writeCheckPair(dir, ["SYNA"]);
    const calendar = (rows: object[], error = false) => writeFileSync(join(dir, "calendar.json"), JSON.stringify({ rows, error }));
    calendar([]); writeFileSync(join(dir, "requests.json"), "0");
    const legacy = { ...terms, id: "legacy", createdAt: "2027-02-27T12:00:00Z", direction: "long", horizonDays: 30, sizePctNav: 1, entryMin: 90, entryMax: 110 };
    writeFileSync(join(dir, "ideas.jsonl"), JSON.stringify(legacy) + "\n");
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/idea-refusals-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", PATH: process.env.PATH!, HOME: dir, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS! }, stderr: "pipe" }));
    const call = async (args: object, error?: string) => {
      const r = await client.callTool({ name: "log_idea", arguments: { ...terms, ...args } });
      const text = (r.content as { text: string }[])[0]!.text;
      if (error) { expect(r.isError, text).toBe(true); expect(text).toBe("Error: " + error); return; }
      expect(r.isError, text).toBeFalsy(); return JSON.parse(text);
    };
    await run({ call, dir, pair, calendar, client, count: () => JSON.parse(readFileSync(join(dir, "requests.json"), "utf8")) });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("desk buy/add requires its own or latest family pair, but exemptions and unchanged bookkeeping survive", async () => {
  await fixture(async ({ call, pair, dir, count }) => {
    await call({}, refusal);
    for (const action of ["add", "buy calls", "buy/shares", "add_shares"]) await call({ action }, refusal);
    const checked = await call(pair);
    expect(checked.check.state).toBe("checked");
    const inherited = await call({ amends: checked.logged, action: "add", sizePctNav: 2 });
    expect(inherited.check.state).toBe("checked");
    expect((await call({ ...pair, verdict: "disagree" })).check.state).toBe("disagrees");
    // Own partial evidence replaces a prior pair as a unit.
    const missing = refusal.replace("no check note; no review note; no reviewer verdict", "no review note; no reviewer verdict");
    await call({ amends: inherited.logged, check: pair.check, sizePctNav: 3 }, missing);
    for (const args of [{ origin: "owner" }, { origin: " OWNER ", action: "add" }, { action: "hold", origin: "owner" }, { origin: "x:@synthetic", deskView: "skip" }, { action: "buy", deskView: "wait" }, ...["buy-to-close", "buy_to_close", "buy to cover"].map(action => ({ action }))]) await call(args);
    await call({ action: "buy call", bucket: "wild", expiry: "2027-03-19", contracts: 1, legs: [{ action: "buy", right: "call", strike: 110, price: .1 }] });
    mkdirSync(join(dir, "telegram"));
    const input = { direction: "in" as const, time: "2027-03-01T00:59:00Z", text: "I agree to these synthetic terms." };
    writeFileSync(join(dir, "telegram", "thread.jsonl"), JSON.stringify(input) + "\n");
    const witness = ownerInputWitnesses(dir, [input])[0]!;
    let head = "legacy";
    for (const args of [{ ownerAgreement: { agreedAt: witness.time, words: witness.words, evidence: witness.evidence } }, { stageFraction: .5 }, { orderIntent: null }, { revokeAgreement: true }]) {
      head = (await call({ amends: head, ...args })).logged;
    }
    await call({ amends: head, stageFraction: .5, sizePctNav: 2 }, refusal);
    expect(count()).toBe(0);
    const rows = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows.filter(row => row.action === "buy/shares")).toHaveLength(0);
  });
});

test("share sales near results require a business case, use New York calendar days and issuer overrides", async () => {
  await fixture(async ({ call, dir, calendar, count, client }) => {
    const row = (reportDate: string) => ({ reportDate, fiscal: "2027Q1" });
    const message = (date: string, source = "provider estimate") => `Refused: SYNA reports results on ${date} (${source}), within 14 days. A desk sell or trim before results needs businessCase: growth, guidance (the trend), resultsMustShow, and sale ('dodges-results' or 'judges-company') with one line of why. The owner's own sells (origin owner) are logged as given.`;
    calendar([row("2027-03-10")]);
    for (const action of ["sell", "trim", "exit", "reduce", "cut"]) await call({ action }, message("2027-03-10"));
    const before = count();
    const accepted = await call({ action: "sell", businessCase });
    await call({ action: "trim", amends: accepted.logged });
    for (const args of [{ action: "sell", origin: "owner" }, { action: "sell puts" }, { action: "sell_to_open" }, { action: "sell", expiry: "2027-03-19", legs: [{ action: "sell", right: "call", strike: 110, price: 1 }] }, { action: "sell", origin: "x:@synthetic", deskView: "skip" }]) await call(args);
    expect(count()).toBe(before);
    calendar([row("2027-03-20")]); await call({ action: "sell" });
    calendar([row("2027-03-14")]); await call({ action: "sell" }, message("2027-03-14"));
    calendar([row("2027-03-15")]); await call({ action: "sell" });
    calendar([row("2027-02-28")]); await call({ action: "sell" }, message("2027-02-28"));
    calendar([]); await call({ action: "sell" });
    calendar([], true); await call({ action: "sell" });
    calendar([{ ...row("2027-03-10"), providerUnavailable: "Synthetic provider error" }]); await call({ action: "sell" });
    // The issuer's report date replaces a provider projection outside the window.
    const confirmed = await client.callTool({ name: "confirm_earnings", arguments: { symbol: "SYNA", fiscal: "2027Q1", reportDate: "2027-03-10", sourceUrl: "https://issuer.example.test/results", reportTime: "after market close" } });
    expect(confirmed.isError).toBeFalsy();
    calendar([row("2027-03-20")]); await call({ action: "sell" }, message("2027-03-10", "confirmed by the company"));
    const stored = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(stored.find(i => i.id === accepted.logged).businessCase).toEqual(businessCase);
  });
});

function retainedAgreement(dir: string) {
  mkdirSync(join(dir, "telegram"), { recursive: true });
  const input = { direction: "in" as const, time: "2027-03-01T01:00:00Z", text: "I agree to these synthetic plan terms." };
  writeFileSync(join(dir, "telegram", "thread.jsonl"), JSON.stringify(input) + "\n");
  const witness = ownerInputWitnesses(dir, [input])[0]!;
  return { agreedAt: witness.time, words: witness.words, evidence: witness.evidence };
}

const plan = { entryMin: 90, entryMax: 110, sizePctNav: 1, horizonDays: 30 };

test("both refusals exempt current owner agreement and inherited live consent, but not revoked consent", async () => {
  await fixture(async ({ call, dir, calendar, count, client }) => {
    calendar([{ reportDate: "2027-03-10", fiscal: "2027Q1" }]);
    const ownerAgreement = retainedAgreement(dir);
    for (const action of ["buy", "sell"]) {
      // Own agreement bypasses even the wait-to-act amendment gate.
      const proposal = await call({ ...plan, action, deskView: "wait" });
      const agreed = await call({ ...plan, action, deskView: "act", amends: proposal.logged, ownerAgreement });
      const changed = await call({ ...plan, action, deskView: "act", sizePctNav: 2, amends: agreed.logged });
      expect(changed.logged).toBeTruthy();

      // Desk view is outside the consent's economic terms, so the inherited
      // agreement stays live across this gated wait-to-act amendment.
      const waiting = await call({ ...plan, action, deskView: "wait" });
      const approved = await call({ ...plan, action, deskView: "wait", amends: waiting.logged, ownerAgreement });
      const active = await call({ ...plan, action, deskView: "act", amends: approved.logged });
      const rows = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(rows.find(i => i.id === active.logged).watchIdentity.agreement).toBeDefined();
      expect(rows.find(i => i.id === changed.logged).watchIdentity.agreement).toBeUndefined();
      const revoked = await call({ ...plan, action, deskView: "act", amends: active.logged, revokeAgreement: true });
      const result = await client.callTool({ name: "log_idea", arguments: { ...terms, ...plan, action, deskView: "act", sizePctNav: 2, amends: revoked.logged } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(action === "buy" ? "Refused: a desk buy or add needs its check pair" : "Refused: SYNA reports results on 2027-03-10");
    }
    // Only the changed, revoked sale is allowed to ask for earnings.
    expect(count()).toBe(1);
  });
});

test("unchanged amendments bypass both refusals regardless of metadata; each changed decision field gates", async () => {
  await fixture(async ({ call, dir, calendar, count, client }) => {
    writeFileSync(join(dir, "notes", "opposition.md"), '---\ntitle: "Synthetic opposite case"\ncreatedAt: 2027-02-28T12:00:00Z\nsymbols: ["SYNA"]\n---\nSynthetic company research.\n');
    let head = "legacy";
    for (const extra of [{ price: 101 }, { contrarian: { note: "opposition.md", stance: "keep" } }, { thesis: "Synthetic additional analysis." }]) {
      head = (await call({ ...plan, amends: head, ...extra })).logged;
    }
    for (const change of [{ action: "add" }, { deskView: "act" }, { sizePctNav: 2 }, { entryMin: 95 }, { entryMax: 105 }, { exitPrice: 80 }]) {
      await call({ ...plan, amends: head, ...change }, refusal);
    }
    const waiting = await call({ ...plan, deskView: "wait" });
    await call({ ...plan, amends: waiting.logged, deskView: "act" }, refusal);

    calendar([{ reportDate: "2027-03-20", fiscal: "2027Q1" }]);
    let sale = (await call({ ...plan, action: "sell" })).logged;
    const before = count();
    calendar([{ reportDate: "2027-03-10", fiscal: "2027Q1" }]);
    for (const extra of [{ price: 101 }, { contrarian: { note: "opposition.md", stance: "keep" } }, { thesis: "Synthetic additional sale analysis." }]) {
      sale = (await call({ ...plan, action: "sell", amends: sale, ...extra })).logged;
    }
    expect(count()).toBe(before);
    const result = await client.callTool({ name: "log_idea", arguments: { ...terms, ...plan, action: "sell", amends: sale, exitPrice: 80 } });
    expect(result.isError).toBe(true);
    expect(count()).toBe(before + 1);
  });
});

test("a sixth open buy-only-when call is refused in the background, warned about in a conversation, and fits once one is withdrawn", async () => {
  await fixture(async ({ call, dir }) => {
    const wait = (symbol: string, more: object = {}) => ({ symbol, action: "wait", source: "background", catalystDate: "2027-03-20", ...more });
    const ids: Record<string, string> = {};
    for (const symbol of ["FICA", "FICB", "FICC", "FICD", "FICE"]) {
      const logged = await call(wait(symbol));
      expect(logged.warning ?? "").not.toContain("is the ceiling");
      ids[symbol] = logged.logged;
    }
    const named = `5 of the desk's own "buy only when" calls are already open and 5 is the ceiling: ${Object.entries(ids).map(([s, id]) => `${s} (${id}, 2027-03-20)`).join(", ")}. FICF goes in only by replacing the weakest: log that one again with amends and action withdrawn, then log this call and name in its thesis which one it replaces and why.`;
    await call(wait("FICF"), `Refused: ${named}`);
    await call(wait("FICF", { action: "buy", deskView: "wait" }), `Refused: ${named}`);
    // What leaves the number as it was passes: a change, a newer call on the same company, a no, the owner's own wait.
    ids.FICA = (await call(wait("FICA", { amends: ids.FICA, sizePctNav: 2 }))).logged;
    ids.FICB = (await call(wait("FICB", { thesis: "A newer synthetic case." }))).logged;
    await call(wait("FICG", { action: "dont-buy" }));
    await call(wait("FICH", { origin: "owner", deskView: "wait", action: "buy" }));
    // Replacing the weakest makes room for one, and only one.
    await call(wait("FICC", { amends: ids.FICC, action: "withdrawn" }));
    await call(wait("FICF"));
    const refused = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    const warned = await call(wait("FICI", { source: "interactive" }));
    expect(warned.warning).toContain(`5 is the ceiling: FICD (${ids.FICD}, 2027-03-20), FICE (${ids.FICE}, 2027-03-20), FICA (${ids.FICA}, 2027-03-20), FICB (${ids.FICB}, 2027-03-20), FICF (`);
    const rows = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    expect(rows.startsWith(refused) && rows.includes(warned.logged)).toBe(true);
  });
});

test("a new date on a closed call counts as opening it again, and a call the owner agreed to is never held up", async () => {
  await fixture(async ({ call, dir, client }) => {
    const wait = (symbol: string, more: object = {}) => ({ symbol, action: "wait", source: "background", catalystDate: "2027-03-20", ...more });
    const old = await call(wait("FICZ", { catalystDate: "2027-02-10" }));
    for (const symbol of ["FICA", "FICB", "FICC", "FICD", "FICE"]) await call(wait(symbol));
    const reopened = await client.callTool({ name: "log_idea", arguments: { ...terms, ...wait("FICZ", { amends: old.logged, catalystDate: "2027-03-25" }) } });
    expect(reopened.isError).toBe(true);
    expect(JSON.stringify(reopened.content)).toContain("5 is the ceiling");
    const proposal = wait("FICQ", { ...plan, action: "buy", deskView: "wait" });
    const proposed = await call({ ...proposal, source: "interactive" });
    expect(proposed.warning).toContain("5 is the ceiling");
    const agreed = await call({ ...proposal, amends: proposed.logged, ownerAgreement: retainedAgreement(dir) });
    expect(agreed.warning ?? "").not.toContain("is the ceiling");
    const changed = await call({ ...proposal, amends: agreed.logged, thesis: "Synthetic additional analysis." });
    expect(changed.warning ?? "").not.toContain("is the ceiling");
    // The agreed plan took no place: replacing one of the five still makes room for exactly one.
    const ficb = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).find(i => i.symbol === "FICB");
    await call(wait("FICB", { amends: ficb.id, action: "withdrawn" }));
    await call(wait("FICF"));
  });
});

test("businessCase rejects blank, multiline, oversized and invalid sale values through the public schema", async () => {
  await fixture(async ({ client }) => {
    for (const value of [null, {}, { ...businessCase, growth: " " }, { ...businessCase, guidance: "one\ntwo" }, { ...businessCase, why: "\none" }, { ...businessCase, resultsMustShow: "x".repeat(501) }, { ...businessCase, sale: "unknown" }]) {
      const result = await client.callTool({ name: "log_idea", arguments: { ...terms, action: "sell", businessCase: value } });
      expect(result.isError).toBe(true);
    }
  });
});

test("direct logIdea stays synchronous and validates business cases before writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-direct-refusals-"));
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNB" }));
    const script = `import {logIdea} from './src/tools';
      const common=${JSON.stringify({ ...terms, action: "sell" })};
      let refused=false;try{logIdea({...common,businessCase:{...${JSON.stringify(businessCase)},growth:' '}})}catch(e){refused=e.message.startsWith('businessCase needs ')}
      const accepted=logIdea({...common,businessCase:${JSON.stringify(businessCase)}});
      console.log(JSON.stringify({refused,synchronous:!!accepted.logged && !('then' in accepted)}));`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources") }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ refused: true, synchronous: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("log_idea returns the warning signs on its symbol and still logs when desk-view.json is broken", async () => {
  const { DESK_VIEW_FILE, writeDeskView } = await import("../src/desk-view");
  const baseView = { version: 1 as const, updatedAt: "2027-02-27T12:00:00Z", view: { asOf: "2027-02-27", risk: "Hold", fact: "Calm", nextEuro: "Index" }, holdings: [], outside: [] };
  await fixture(async ({ call, dir }) => {
    const sign = { id: "syna-supply", name: "Fictional supply squeeze", on: true, since: "2027-02-20", symbols: ["SYNA"],
      summary: "A fictional supplier cut output", tripped: "A fictional supplier cut output", source: "https://example.com/fic", clears: "Output returns", updatedAt: "2027-02-27" };
    writeDeskView(dir, { ...baseView, signs: [sign] });
    const owner = { origin: "owner", action: "hold", thesis: "Synthetic owner reason." };
    const first = await call(owner);
    expect(first.warningSigns.on.map((s: { id: string }) => s.id)).toEqual([sign.id]);
    writeDeskView(dir, { ...baseView, signs: [{ ...sign, symbols: ["SYNQ"] }] });
    expect((await call({ ...owner, thesis: "Another synthetic reason." })).warningSigns).toBeUndefined();
    writeFileSync(join(dir, DESK_VIEW_FILE), "{corrupt", "utf8");
    const broken = await call({ ...owner, thesis: "A third synthetic reason." });
    expect(broken.logged).toBeTruthy();
    expect(broken.warningSigns.on).toEqual([]);
    expect(broken.warningSigns.errors).toHaveLength(1);
    const stored = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    expect(stored).not.toContain("warningSigns");
  });
});

useTelegramOwner();
