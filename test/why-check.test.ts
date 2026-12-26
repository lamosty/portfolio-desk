import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readWeeklyPage, writeWeeklyPageAtomic } from "../src/weekly-page";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claimWhyChecks, completeWhyCheck, whyCheckTitle, type WhyCheckContext } from "../src/why-check";
import { readWhyReadState, saveWhyReadState, whyReadStage, type WhyReadRow } from "../src/why-read";

const NOW = "2026-01-06T01:15:00.000Z";
const row = (key: string, held = false): WhyReadRow => ({ key, symbol: key, name: key, kind: "stock", direction: "buy", held, watchlist: false, universe: true, metrics: {}, flags: [{ id: key, flag: "leader", sessionDate: "2026-01-05", since: "2026-01-05", metrics: {} }] });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-why-check-"));
  mkdirSync(join(root, "leaders"), { mode: 0o700 }); mkdirSync(join(root, "notes"), { mode: 0o700 });
  const items = Object.fromEntries(["FICX", "FICY", "FICZ", "FICH"].map(key => [key, { status: "done" as const, row: row(key, key === "FICH"), lastReadAt: NOW,
    verdict: { reason: "found" as const, business: "holds" as const }, notePaths: ["notes/why.md"], check: { status: "due" as const, dueAt: "2026-01-06T06:00:00.000Z" } }]));
  saveWhyReadState(root, { version: 1, items });
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) };
}
function note(root: string, file: string, ctx: WhyCheckContext, review = false, model = review ? "Codex / gpt-6.1-sol" : "Claude / opus", ids: string[] = []) {
  const ladder = { symbol: ctx.row.symbol, expectedReturnPct: 5, horizon: "2026-07-06", lossAtExitPct: 20, evidenceDate: "2026-01-06", lossKind: "scenario", returnParts: [{ label: "Synthetic downside scenario", pct: 5, basis: "scenario" }] };
  writeFileSync(join(root, "notes", file), `---\ntitle: ${JSON.stringify(whyCheckTitle(ctx, review))}\ncreatedAt: ${NOW}\nsource: background\njob: ${review ? "why-review" : "why-check"}\nmodel: ${model}\nsymbols: ["${ctx.row.symbol}"]\nideaIds: ${JSON.stringify(ids)}\n${review ? "" : "ladderView: " + JSON.stringify(ladder) + "\n"}---\n${review ? "Verdict: agree\n" : ""}Synthetic business gain supports the sized proposal.\n`, { mode: 0o600 });
}

test("three checks per night are durably reserved, holdings first, even after failures or reruns", () => {
  const f = fixture();
  try {
    const first = claimWhyChecks(f.root, NOW);
    expect(first).toHaveLength(3); expect(first[0]!.row.key).toBe("FICH");
    expect(claimWhyChecks(f.root, NOW)).toHaveLength(0);
    expect(Object.values(readWhyReadState(f.root).items).filter(i => i.check?.status === "checking")).toHaveLength(3);
    expect(claimWhyChecks(f.root, "2026-01-07T01:15:00.000Z")).toHaveLength(3);
    expect(existsSync(join(f.root, "telegram"))).toBe(false);
  } finally { f.clean(); }
});

test("a writer hand-off requires publication and the configured engine; only a published reviewed idea completes the pair", () => {
  const f = fixture();
  try {
    const ctx = claimWhyChecks(f.root, NOW)[0]!, file = join(f.root, "context.json");
    writeFileSync(file, JSON.stringify(ctx), { mode: 0o600 }); note(f.root, "check.md", ctx);
    const terminal = 'WHY_CHECK: {"note":"check.md"}';
    expect(() => completeWhyCheck(f.root, "why-check", file, [], terminal)).toThrow("not published");
    note(f.root, "check.md", ctx, false, "Codex / gpt-6.1-sol");
    expect(() => completeWhyCheck(f.root, "why-check", file, ["notes/check.md"], terminal)).toThrow("metadata");
    note(f.root, "check.md", ctx); completeWhyCheck(f.root, "why-check", file, ["notes/check.md"], terminal);
    expect(JSON.parse(readFileSync(file, "utf8")).checkNote).toBe("check.md");
    note(f.root, "review.md", ctx, true, undefined, ["fiction-idea"]);
    const review = 'WHY_REVIEW: {"note":"review.md","ideaId":"fiction-idea"}';
    expect(() => completeWhyCheck(f.root, "why-review", file, ["notes/review.md"], review)).toThrow("incomplete");
    writeFileSync(join(f.root, "ideas.jsonl"), JSON.stringify({ id: "fiction-idea", symbol: ctx.row.symbol, createdAt: NOW, source: "background", origin: "desk", model: "Codex / gpt-6.1-sol", action: "buy", sizePctNav: 2, horizonDays: 180, thesis: "Synthetic supported growth.", invalidation: "Capacity fails to grow.", check: "check.md", review: "review.md", verdict: "agree", tape: { flow: "with", story: "Synthetic capacity story." } }) + "\n", { mode: 0o600 });
    completeWhyCheck(f.root, "why-review", file, ["notes/review.md"], review);
    expect(readWhyReadState(f.root).items[ctx.ids[0]!]!.check).toMatchObject({ status: "done", checkNote: "check.md", reviewNote: "review.md", verdict: "agree", ideaIds: ["fiction-idea"] });
    expect(existsSync(join(f.root, "telegram"))).toBe(false); expect(existsSync(join(f.root, "stress-watch.json"))).toBe(false);
  } finally { f.clean(); }
});

test("notification paths never harvest research notes, and price-job briefs forbid separate sends", () => {
  for (const file of ["src/telegram.ts", "scripts/telegram-listen.ts", "scripts/telegram-send.ts", "scripts/job-notify.ts", "src/stress-watch.ts"]) {
    expect(readFileSync(join(import.meta.dir, "..", file), "utf8")).not.toMatch(/\breadNotes\s*\(/);
  }
  for (const file of ["jobs/why-read.md", "jobs/why-check.md", "jobs/why-review.md"]) {
    const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
    expect(text).toContain("Telegram"); expect(text).toContain("job-notify"); expect(text).toMatch(/never.*ALERT|never `ALERT|Never finish with `ALERT/);
  }
  for (const file of ["src/why-read.ts", "src/why-check.ts", "scripts/why-read.ts", "scripts/why-check.ts"]) {
    expect(readFileSync(join(import.meta.dir, "..", file), "utf8")).not.toMatch(/notifyJobLead|queueStressWake|telegram-send|sendMessage/);
  }
});

test("the actual runner publishes a writer then an opposite-engine reviewed call without notification state", async () => {
  const f = fixture(), bin = join(f.root, ".local/bin");
  try {
    mkdirSync(bin, { recursive: true }); symlinkSync(process.execPath, join(bin, "bun"));
    writeFileSync(join(bin, "op"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    const ctx = claimWhyChecks(f.root, NOW)[0]!, file = join(f.root, "frozen.json");
    writeFileSync(file, JSON.stringify(ctx), { mode: 0o600 });
    const stub = `#!${process.execPath}
import {readFileSync,writeFileSync,appendFileSync} from "node:fs";
const args=process.argv.slice(2), input=await Bun.stdin.text(), review=process.env.DESK_JOB_ENGINE==='codex';
const context=JSON.parse(input.split('\\n').find(line=>line.startsWith('{"date":')));
const draft=review ? args.find(x=>x.startsWith('mcp_servers=')).match(/"serve","([^"]+)"/)[1] : JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.desk.args.at(-1);
const symbol=context.row.symbol, note=review?'review.md':'check.md', model=review?'Codex / gpt-6.1-sol':'Claude / opus';
const ladder={symbol,expectedReturnPct:5,horizon:'2026-07-06',lossAtExitPct:20,evidenceDate:'2026-01-06',lossKind:'scenario',returnParts:[{label:'Synthetic scenario',pct:5,basis:'scenario'}]};
const title=(review?'Price review: ':'Price check: ')+context.row.name+' '+context.row.direction+', '+context.date;
writeFileSync(draft+'/notes/'+note,'---\\ntitle: '+JSON.stringify(title)+'\\ncreatedAt: ${NOW}\\nsource: background\\njob: '+(review?'why-review':'why-check')+'\\nmodel: '+model+'\\nsymbols: '+JSON.stringify([symbol])+'\\nideaIds: '+JSON.stringify(review?['fiction-runner']:[])+'\\n'+(review?'':'ladderView: '+JSON.stringify(ladder)+'\\n')+'---\\n'+(review?'Verdict: agree\\n':'')+'Synthetic supported business gain. Buy 2% (about 2 shares), subject to growth holding.\\n',{mode:0o600});
if(review) appendFileSync(draft+'/ideas.jsonl',JSON.stringify({id:'fiction-runner',symbol,createdAt:'${NOW}',source:'background',origin:'desk',model,action:'buy',direction:'long',sizePctNav:2,horizonDays:180,thesis:'Synthetic supported business gain.',invalidation:'Capacity fails to grow.',check:context.checkNote,review:note,verdict:'agree',tape:{flow:'with',story:'Synthetic capacity story.'}})+'\\n',{mode:0o600});
console.log((review?'WHY_REVIEW: ':'WHY_CHECK: ')+JSON.stringify({note,...(review?{ideaId:'fiction-runner'}:{})}));
if(!review) console.log('The reviewer takes it from here.');
`;
    for (const engine of ["claude", "codex"]) writeFileSync(join(bin, engine), stub, { mode: 0o700 });
    for (const engine of ["claude", "codex"]) {
      const child = Bun.spawn(["bash", "scripts/run-job.sh", engine === "claude" ? "why-check" : "why-review", file], { cwd: join(import.meta.dir, ".."),
        env: { TMPDIR: process.env.TMPDIR!, HOME: f.root, PATH: `${bin}:${process.env.PATH}`, DESK_DATA_DIR: f.root, OML_DIR: join(f.root, "legacy"), DESK_ENV_FILE: join(f.root, "absent.env"),
          DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: engine === "claude" ? "opus" : "gpt-6.1-sol", DESK_JOB_EFFORT: "high", DESK_JOB_LIMIT_EXIT: "4", DESK_HTTP_STATE_DIR: join(f.root, "http"), DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(status, err + out).toBe(0);
    }
    expect(readWhyReadState(f.root).items[ctx.ids[0]!]!.check).toMatchObject({ status: "done", verdict: "agree", ideaIds: ["fiction-runner"] });
    const runs = readFileSync(join(f.root, "logs/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(runs.map(r => [r.job, r.engine, r.outcome])).toEqual([["why-check", "claude", "ok"], ["why-review", "codex", "ok"]]);
    expect(existsSync(join(f.root, "telegram"))).toBe(false); expect(existsSync(join(f.root, "stress-watch.json"))).toBe(false);
  } finally { f.clean(); }
});

test("a job draft holds real copies of the state records, which its readers accept, and links the rest", () => {
  const f = fixture(), draft = join(f.root, "job-drafts", "synthetic");
  try {
    const day = NOW.slice(0, 10);
    writeWeeklyPageAtomic(f.root, day, `---\ntitle: Weekly view\nupdated: ${day}\nstatus: current\nsources: []\n---\n## Now\nSynthetic weekly text.\n## Decided\n\n## Replaced\n`);
    writeFileSync(join(f.root, "desk-view.lock"), "", { mode: 0o600 });
    mkdirSync(join(f.root, "flex"), { mode: 0o700 });
    const env = { PATH: process.env.PATH!, HOME: f.root, DESK_DATA_DIR: f.root, OML_DIR: join(f.root, "absent"), DESK_ENV_FILE: join(f.root, "absent.env") };
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "ops/job-run.ts", ...args], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, ...env } });
    expect(run("prepare", draft, "synthetic", "why-review", "").exitCode).toBe(0);
    expect(lstatSync(join(draft, "weekly")).isDirectory()).toBe(true);
    expect(lstatSync(join(draft, "weekly", "latest.md")).isFile()).toBe(true);
    expect(existsSync(join(draft, "desk-view.lock"))).toBe(false);
    expect(lstatSync(join(draft, "flex")).isSymbolicLink()).toBe(true);
    const checked = run("check-state", draft);
    expect(checked.exitCode, checked.stdout.toString()).toBe(0);
    const weekly = readWeeklyPage(draft);
    expect(weekly && !("unavailable" in weekly)).toBe(true);
  } finally { f.clean(); }
});

test("a price check whose draft cannot read the desk's state retries once, then fails with one line before any model starts", async () => {
  const f = fixture(), bin = join(f.root, ".local/bin");
  try {
    mkdirSync(bin, { recursive: true }); symlinkSync(process.execPath, join(bin, "bun"));
    for (const engine of ["claude", "codex"]) writeFileSync(join(bin, engine), `#!/bin/sh\ntouch "${join(f.root, "engine-started")}"\n`, { mode: 0o700 });
    // A desk view its reader rejects stands for any record the draft cannot read.
    writeFileSync(join(f.root, "desk-view.json"), "{}\n", { mode: 0o600 });
    const ctx = claimWhyChecks(f.root, NOW)[0]!, file = join(f.root, "frozen.json");
    writeFileSync(file, JSON.stringify(ctx), { mode: 0o600 });
    const child = Bun.spawn(["bash", "scripts/run-job.sh", "why-check", file], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, HOME: f.root, PATH: `${bin}:${process.env.PATH}`, DESK_DATA_DIR: f.root, OML_DIR: join(f.root, "legacy"), DESK_ENV_FILE: join(f.root, "absent.env"),
        DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "opus", DESK_JOB_EFFORT: "high", DESK_JOB_LIMIT_EXIT: "4", DESK_HTTP_STATE_DIR: join(f.root, "http"), DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status).toBe(1);
    expect(existsSync(join(f.root, "engine-started"))).toBe(false);
    expect(err).toContain("failed before the model started, after one retry: desk state unreadable: desk view and warning signs");
    const runs = readFileSync(join(f.root, "logs/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(runs.map(r => [r.job, r.outcome])).toEqual([["why-check", "failed"]]);
    expect(readFileSync(join(f.root, "logs", runs[0].logFile), "utf8")).toContain("desk state unreadable: desk view and warning signs");
    const item = readWhyReadState(f.root).items[ctx.ids[0]!]!;
    expect(item.check).toMatchObject({ status: "checking", lastFailure: { job: "why-check" } });
    expect(whyReadStage(item)).toMatch(/^checking \(call by [^)]+\); the check run of \d{4}-\d{2}-\d{2} failed: desk state unreadable: desk view and warning signs/);
  } finally { f.clean(); }
});
