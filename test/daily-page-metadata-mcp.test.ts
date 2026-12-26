import { useTelegramOwner } from "./fixtures/telegram-owner";
import { writeCheckPair } from "./fixtures/check-pair";
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ownerInputWitnesses, readJournal } from "../src/idea-journal";
import { publishJob } from "../src/job-publication";
const decode = (r: any) => JSON.parse(r.content[0].text);
test("actual MCP carries stage/order, exact copied response and server-computed canonical note witness through publication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-mcp-")), client = new Client({ name: "page-metadata", version: "1" });
  try {
    mkdirSync(join(dir, "telegram")); mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 0 } }));
    writeFileSync(join(dir, "clock.txt"), "2027-04-08T15:00:00Z");
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/note-duplicates-probe.ts", dir], env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir }, stderr: "pipe" }));
    const terms = { ...writeCheckPair(dir, ["SYN"]), symbol: "SYN", action: "buy", thesis: "Synthetic current proposal.", price: 93, source: "interactive", model: "Fixture / page",
      entryMin: 90, entryMax: 95, sizePctNav: 4, horizonDays: 30, stageFraction: .5,
      orderIntent: { kind: "limit", side: "buy", price: 94, currency: "USD", unit: "share", validUntil: "2027-04-10", state: "open" } };
    const first = await client.callTool({ name: "log_idea", arguments: terms }); expect(first.isError).toBeFalsy(); const logged = decode(first);
    expect(logged.intent.headId).toBe(logged.logged);
    const human = { direction: "in" as const, time: "2027-04-08T15:01:00Z", text: "  Keep this as a proposal for now.  " };
    writeFileSync(join(dir, "telegram", "thread.jsonl"), JSON.stringify(human) + "\n");
    const context = { kind: "owner_reply", ownerInputWitnesses: ownerInputWitnesses(dir, [human]) }, witness = context.ownerInputWitnesses[0]!;
    writeFileSync(join(dir, "clock.txt"), "2027-04-08T15:02:00Z");
    const response = { at: witness.time, words: witness.words, evidence: witness.evidence, termsHash: logged.intent.termsHash };
    const answered = await client.callTool({ name: "log_idea", arguments: { ...terms, amends: logged.logged, stageFraction: undefined, orderIntent: undefined, ownerResponse: response } });
    expect(answered.isError).toBeFalsy(); const second = decode(answered);
    expect(readJournal(dir).ideas.at(-1)!.ownerResponse!.words).toBe(human.text); expect(readJournal(dir).ideas.at(-1)!.stageFraction).toBe(.5);
    expect(readJournal(dir).ideas.at(-1)!.watchIdentity!.agreement).toBeUndefined();
    const malformed = await client.callTool({ name: "log_idea", arguments: { ...terms, amends: second.logged, ownerResponse: { ...response, words: human.text.trim() } } }); expect(malformed.isError).toBe(true);
    writeFileSync(join(dir, "notes", "research.md"), '---\ntitle: "Synthetic research"\ncreatedAt: 2027-04-08T14:00:00Z\nsource: background\njob: research\nrunId: "11111111-1111-1111-1111-111111111111"\nrevision: 1\nsymbols: ["SYN"]\nsources: []\n---\nA synthetic open results question.\n');
    const notes = await client.callTool({ name: "read_notes", arguments: { symbol: "SYN", detail: true } }); expect(notes.isError).toBeFalsy(); const sourceNote = decode(notes).notes.find((note: any) => note.file === "research.md").sourceNote;
    expect(sourceNote).toMatchObject({ file: "research.md", revision: 1 }); expect(sourceNote.digest).toHaveLength(64);
    writeFileSync(join(dir, "clock.txt"), "2027-04-08T15:03:00Z");
    const discussed = await client.callTool({ name: "log_idea", arguments: { ...terms, amends: second.logged, discussions: [{ kind: "earnings_question", state: "open", sourceNote }] } }); expect(discussed.isError).toBeFalsy();
    const current = readJournal(dir).ideas.at(-1)!;
    const draft = join(dir, "draft"); mkdirSync(draft); mkdirSync(join(draft, "notes"));
    const baseline = readFileSync(join(dir, "ideas.jsonl"), "utf8");
    writeFileSync(join(draft, "baseline.json"), JSON.stringify({ runId: "synthetic-publication", job: "reply", ownerReply: witness, liveDataDir: dir, ideas: baseline, notes: {} }));
    writeFileSync(join(draft, "ideas.jsonl"), baseline + JSON.stringify({ ...current, id: "published", amends: current.id, createdAt: "2027-04-08T15:04:00Z", stageFraction: null, ownerAgreement: undefined, watchIdentity: undefined }) + "\n");
    await publishJob(draft, dir, new AbortController().signal);
    const published = readJournal(dir).ideas.at(-1)!; expect(published.stageFraction).toBeNull(); expect(published.orderIntent).toEqual(current.orderIntent);
    expect(published.ownerResponse).toEqual(response); expect(published.discussions).toEqual(current.discussions); expect(published.watchIdentity!.agreement).toBeUndefined();
    expect(published.watchIdentity!.termsHash).not.toBe(current.watchIdentity!.termsHash); expect(published.publicationId).toBe("synthetic-publication");
    writeFileSync(join(dir, "clock.txt"), "2027-04-08T15:05:00Z");
    const peek = await client.callTool({ name: "whats_new", arguments: { peek: true, detail: true } }); expect(peek.isError).toBeFalsy();
    const row = decode(peek).ideasLogged.find((r: any) => r.id === "published"); expect(row.orderIntent).toEqual(terms.orderIntent); expect(row.ownerResponse.words).toBe(human.text); expect(row.discussions[0].sourceNote).toEqual(sourceNote);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

useTelegramOwner();
