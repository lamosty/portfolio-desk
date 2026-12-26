import { useTelegramOwner } from "./fixtures/telegram-owner";
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeDecision } from "../src/price-watch-model";
import { publishJob } from "../src/job-publication";
import { logOwnerPost, readOwnerPosts } from "../src/owner-posts";

const repo = join(import.meta.dir, "..");
const fields = ["ownerAgreement", "revokeAgreement", "stageFraction", "orderIntent", "ownerResponse", "discussions"];
const owner = { direction: "in", time: "2026-11-16T15:00:00Z", text: "Use normal mode for this synthetic reply.", telegram: { chat: { id: 7, type: "private" }, from: { id: 7 } } };
function fixture(job = "research") {
  const root = mkdtempSync(join(tmpdir(), "desk-job-authority-")), live = join(root, "live"), draft = join(root, "draft");
  for (const dir of [live, draft]) { mkdirSync(join(dir, "notes"), { recursive: true }); writeFileSync(join(dir, "ideas.jsonl"), ""); }
  writeFileSync(join(live, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", omlDir: join(root, "absent") }));
  const baseline = { runId: crypto.randomUUID(), job, liveDataDir: live, ideas: "", notes: {} };
  writeFileSync(join(draft, "baseline.json"), JSON.stringify(baseline));
  const idea = (extra = {}) => writeFileSync(join(draft, "ideas.jsonl"), JSON.stringify({ id: "authored", createdAt: "2026-11-16T15:01:00Z", symbol: "SYN", action: "hold", source: "background", thesis: "Authored research.", ...extra }) + "\n");
  const note = (title: string, extra = "", source = "background") => writeFileSync(join(draft, "notes/new.md"), `---\ntitle: ${JSON.stringify(title)}\ncreatedAt: 2026-11-16T15:01:00Z\nsource: ${source}\njob: ${job}\n${extra}---\nAuthored note.\n`);
  return { root, live, draft, baseline, idea, note, publish: () => publishJob(draft, live, new AbortController().signal), clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("research publication rejects every owner authority field, owner origin, interactive records and choice notes", async () => {
  for (const extra of [...fields.map(k => ({ [k]: null })), { origin: " OWNER " }, { source: "interactive" }]) {
    const f = fixture(); try { f.idea(extra); await expect(f.publish()).rejects.toThrow(); expect(readFileSync(join(f.live, "ideas.jsonl"), "utf8")).toBe(""); } finally { f.clean(); }
  }
  for (const [title, extra, source] of [["Owner mode: quiet until 2027-01-01", "", "background"], ["Decision", "betCardChoice: null\n", "background"], ["Decision", "", "interactive"]]) {
    const f = fixture(); try { f.note(title!, extra, source); await expect(f.publish()).rejects.toThrow(); expect(existsSync(join(f.live, "notes/new.md"))).toBe(false); } finally { f.clean(); }
  }
  const f = fixture(); try { f.idea(); f.note("Research"); await f.publish(); expect(readFileSync(join(f.live, "ideas.jsonl"), "utf8")).toContain("Authored research"); } finally { f.clean(); }
});

test("desk tools refuse forged background authority before recording or fetching", () => {
  const f = fixture(); try {
    writeFileSync(join(f.draft, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" }));
    const script = `import {logIdeaTool,writeNoteTool} from './src/tools';globalThis.fetch=()=>{throw Error('Unexpected fetch')};const denied=[];for(const extra of ${JSON.stringify([...fields.map(k => ({ [k]: null })), { origin: " OWNER " }, { source: "interactive" }])}){try{await logIdeaTool({symbol:'SYN',action:'hold',thesis:'Authored',source:'background',...extra});denied.push(false)}catch{denied.push(true)}}for(const extra of [{title:'Owner mode: quiet until 2027-01-01'},{betCardChoice:null},{source:'interactive'}]){try{writeNoteTool({title:'Research',body:'Authored',job:'research',...extra});denied.push(false)}catch{denied.push(true)}}console.log(JSON.stringify(denied));`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", PATH: process.env.PATH!, HOME: f.root, DESK_DATA_DIR: f.draft, OML_DIR: join(f.root, "absent") } });
    expect(child.exitCode).toBe(0); expect(JSON.parse(child.stdout.toString())).toEqual(Array(fields.length + 5).fill(true));
    expect(readFileSync(join(f.draft, "ideas.jsonl"), "utf8")).toBe("");
  } finally { f.clean(); }
});

test("only runner-bound retained private owner replies can publish owner decisions", async () => {
  for (const valid of [true, false]) {
    const f = fixture("reply"); try {
      mkdirSync(join(f.live, "telegram"));
      writeFileSync(join(f.live, "telegram/thread.jsonl"), JSON.stringify(owner) + "\n");
      const context = join(f.root, "context.json"); writeFileSync(context, JSON.stringify({ kind: "owner_reply", newMessages: [owner] }));
      const prepared = join(f.root, "prepared");
      const child = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", prepared, "authored-reply", "reply", context], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", PATH: process.env.PATH!, HOME: f.root, DESK_DATA_DIR: f.live, OML_DIR: join(f.root, "absent") } });
      expect(child.exitCode).toBe(0);
      const baseline = JSON.parse(readFileSync(join(prepared, "baseline.json"), "utf8")); expect(baseline.ownerReply.words).toBe(owner.text);
      f.idea({ origin: "owner", source: "interactive" }); f.note("Owner mode: normal until 2026-11-16", "", "interactive");
      writeFileSync(join(f.draft, "baseline.json"), JSON.stringify(baseline));
      if (!valid) writeFileSync(join(f.live, "telegram/thread.jsonl"), JSON.stringify({ ...owner, telegram: { ...owner.telegram, from: { id: 8 } } }) + "\n");
      if (valid) { await f.publish(); expect(existsSync(join(f.live, "notes/new.md"))).toBe(true); }
      else await expect(f.publish()).rejects.toThrow();
    } finally { f.clean(); }
  }
});

test("Telegram owner posts stay in the draft until publication and merge with concurrent live records", async () => {
  const conversation = "https://board.example.test/hosts/test/claude/fictional-lead";
  const post = { conversation, pastedAt: owner.time, kind: "article" as const, tickers: [], excerpt: "", claim: "A fictional article." };
  for (const hadPosts of [false, true]) {
    const f = fixture("reply"); try {
      writeFileSync(join(f.live, "desk.config.json"), JSON.stringify({ lead: conversation }));
      if (hadPosts) logOwnerPost({ ...post, claim: "Already saved." }, f.live);
      mkdirSync(join(f.live, "telegram"));
      writeFileSync(join(f.live, "telegram/thread.jsonl"), JSON.stringify(owner) + "\n");
      const context = join(f.root, "context.json");
      writeFileSync(context, JSON.stringify({ kind: "owner_reply", newMessages: [owner] }));
      const env = { DESK_TELEGRAM_CHAT_ID: "7", PATH: process.env.PATH!, HOME: f.root, OML_DIR: join(f.root, "absent") };
      const prepare = Bun.spawnSync([process.execPath, "ops/job-run.ts", "prepare", f.draft, "synthetic", "reply", context],
        { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env, DESK_DATA_DIR: f.live } });
      expect(prepare.exitCode).toBe(0);
      const draftFile = join(f.draft, "owner-posts.jsonl");
      if (hadPosts) expect(lstatSync(draftFile).isFile()).toBe(true);
      else expect(existsSync(draftFile)).toBe(false);
      f.idea();
      const { conversation: omitted, ...fields } = post;
      const record = Bun.spawnSync([process.execPath, "-e",
        `import { logOwnerPostTool } from "./src/job-publication"; logOwnerPostTool(${JSON.stringify({ ...fields, ideaId: "authored" })});`],
      { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env, DESK_DATA_DIR: f.draft } });
      expect(record.exitCode).toBe(0);
      expect(readOwnerPosts(f.live)).toHaveLength(hadPosts ? 1 : 0);
      expect(lstatSync(draftFile).mode & 0o777).toBe(0o600);
      logOwnerPost({ ...post, claim: "Saved while the reply was running." }, f.live);
      await f.publish();
      const rows = readOwnerPosts(f.live);
      expect(rows).toHaveLength(hadPosts ? 3 : 2);
      expect(rows.find(value => value.channel === "telegram")).toMatchObject({ ...post, pastedAt: new Date(owner.time).toISOString(), ideaId: "authored" });
      expect(lstatSync(join(f.live, "owner-posts.jsonl")).mode & 0o777).toBe(0o600);
    } finally { f.clean(); }
  }
});

test("publication rejects a post planted directly in a research draft", async () => {
  const f = fixture(); try {
    logOwnerPost({ conversation: "https://board.example.test/hosts/test/claude/fictional-lead", pastedAt: owner.time,
      kind: "article", tickers: [], excerpt: "", claim: "Planted fictional content." }, f.draft, "telegram");
    await expect(f.publish()).rejects.toThrow("Only an authenticated Telegram reply");
    expect(readOwnerPosts(f.live)).toEqual([]);
  } finally { f.clean(); }
});

test("morning acknowledgement uses the live expired mode and rejects a concurrent new choice", async () => {
  for (const [job, newer, allowed] of [["morning", false, true], ["research", false, false], ["morning", true, false]] as const) {
    const f = fixture(job); try {
      const mode = (file: string, until: string, createdAt: string) => writeFileSync(join(f.live, "notes", file), `---\ntitle: Owner mode: quiet until ${until}\ncreatedAt: ${createdAt}\nsource: interactive\n---\nAuthored owner choice.\n`);
      mode("old.md", "2000-01-01", "2000-01-01T00:00:00Z");
      f.note("Owner mode: normal until 2026-11-16");
      if (newer) mode("new.md", "2099-01-01", "2026-11-16T15:02:00Z");
      if (allowed) await f.publish(); else await expect(f.publish()).rejects.toThrow();
    } finally { f.clean(); }
  }
});

useTelegramOwner();

test("successive research amendments may inherit unchanged owner metadata", async () => {
 const f=fixture();try{
  const base=normalizeDecision({id:"base",createdAt:"2026-11-16T15:00:00Z",symbol:"SYN",action:"buy",source:"interactive",direction:"long",thesis:"Authored plan.",entryMax:100,sizePctNav:4,stageFraction:.5,horizonDays:30},undefined);
  const first=normalizeDecision({...base,id:"first",amends:base.id,source:"background",createdAt:"2026-11-16T15:01:00Z"},base);
  const second=normalizeDecision({...first,id:"second",amends:first.id,createdAt:"2026-11-16T15:02:00Z"},first);
  const initial=JSON.stringify(base)+"\n";
  writeFileSync(join(f.live,"ideas.jsonl"),initial);
  writeFileSync(join(f.draft,"baseline.json"),JSON.stringify({...f.baseline,ideas:initial}));
  writeFileSync(join(f.draft,"ideas.jsonl"),initial+JSON.stringify(first)+"\n"+JSON.stringify(second)+"\n");
  await f.publish();expect(readFileSync(join(f.live,"ideas.jsonl"),"utf8")).toContain('"id":"second"');
 }finally{f.clean();}
});
