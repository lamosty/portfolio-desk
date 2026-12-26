import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, ".."), dirs: string[] = [];
const lead = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
const buildLead = "https://board.example.org/hosts/example-host/codex/22222222-2222-2222-2222-222222222222";
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "desk-lead-test-")); dirs.push(root);
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ coplora: { url: "https://board.example.org" }, ...settings }));
  return root;
}
async function run(root: string, args: string[], input?: string) {
  const child = Bun.spawn([process.execPath, ...args], { cwd: repo,
    env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root, OML_DIR: join(root, "legacy") },
    stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

test("lead CLI reads the installation links as text or parsed JSON", async () => {
  const root = fixture({ lead, buildLead });
  expect(await run(root, ["scripts/lead.ts"])).toEqual({ code: 0, out: lead, err: "" });
  expect(await run(root, ["scripts/lead.ts", "--build"])).toEqual({ code: 0, out: buildLead, err: "" });
  for (const args of [["--json"], ["--build", "--json"]]) {
    const result = await run(root, ["scripts/lead.ts", ...args]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ host: "example-host", engine: args.includes("--build") ? "codex" : "claude",
      id: args.includes("--build") ? "22222222-2222-2222-2222-222222222222" : "11111111-1111-1111-1111-111111111111" });
  }
});

test("public defaults leave both leads unset and the CLI exits 1 plainly", async () => {
  const root = fixture();
  const defaults = await run(root, ["-e", 'const {config}=await import("./src/config"); const c=config(); console.log(JSON.stringify([c.lead,c.buildLead]));']);
  expect(defaults).toEqual({ code: 0, out: '["",""]', err: "" });
  for (const [args, key] of [[[], "lead"], [["--build"], "buildLead"]] as const) {
    expect(await run(root, ["scripts/lead.ts", ...args])).toEqual({ code: 1, out: "", err: `No ${key} configured in desk.config.json.` });
  }
});

test("a non-text setting is a configuration error; a malformed link fails only where the lead is used", async () => {
  for (const key of ["lead", "buildLead"]) {
    for (const value of [null, 42]) {
      const root = fixture({ [key]: value });
      const result = await run(root, ["-e", 'const {config}=await import("./src/config"); for(let i=0;i<2;i++){try{config();process.exitCode=2}catch(e){console.log(e.message)}}']);
      expect(result.code).toBe(0);
      expect(result.out.split("\n")).toEqual(Array(2).fill(`Invalid desk.config.json ${key}: expected a Coplora conversation link or an empty string.`));
    }
    for (const value of [" ", "not a link", lead.replace("board.example.org", "other.example.org"), lead.replace("/claude/", "/shell/"), `${lead}?synthetic=1`, `${lead}#fragment`, lead.replace("11111111-1111-1111-1111-111111111111", "invalid")]) {
      const root = fixture({ [key]: value });
      expect((await run(root, ["-e", 'const {config}=await import("./src/config"); config(); console.log("loaded")'])).out).toBe("loaded");
      expect(await run(root, ["scripts/lead.ts", ...(key === "buildLead" ? ["--build"] : [])])).toEqual({ code: 1, out: "", err: `Invalid desk.config.json ${key}: expected a Coplora conversation or chat link on this board.` });
    }
  }
});

test("key-news feeds need a short one-line name and an HTTPS address; names are trimmed, the title prefix is kept as written", async () => {
  const read = 'const {config}=await import("./src/config"); try{console.log(JSON.stringify(config().keyNews))}catch(e){console.log(e.message)}';
  const ok = fixture({ keyNews: { headlines: { name: "  Example wire ", url: "https://wire.example.org/rss", titlePrefix: "Example wire: " },
    search: { name: "Example search", url: "https://search.example.org/rss?q=x", everyMinutes: 10 } } });
  expect(JSON.parse((await run(ok, ["-e", read])).out)).toEqual({ headlines: { name: "Example wire", url: "https://wire.example.org/rss", titlePrefix: "Example wire: " },
    search: { name: "Example search", url: "https://search.example.org/rss?q=x", everyMinutes: 10 } });
  const feedError = "Invalid desk.config.json keyNews feed. Use a short name and an HTTPS URL without credentials.";
  for (const headlines of [{ name: "Wire", url: "http://wire.example.org/rss" }, { name: "Wire", url: "https://user:pass@wire.example.org/rss" },
    { name: "   ", url: "https://wire.example.org/rss" }, { name: `${"x".repeat(61)}`, url: "https://wire.example.org/rss" },
    { name: "Wire\nline", url: "https://wire.example.org/rss" }])
    expect((await run(fixture({ keyNews: { headlines } }), ["-e", read])).out).toBe(feedError);
  expect((await run(fixture({ keyNews: { headlines: { name: `  ${"x".repeat(60)}  `, url: "https://wire.example.org/rss" } } }), ["-e", read])).out)
    .toBe(JSON.stringify({ headlines: { name: "x".repeat(60), url: "https://wire.example.org/rss" } }));
  for (const titlePrefix of ["", "  ", "Wire\n", "x".repeat(61), 7])
    expect((await run(fixture({ keyNews: { headlines: { name: "Wire", url: "https://wire.example.org/rss", titlePrefix } } }), ["-e", read])).out)
      .toBe("Invalid desk.config.json keyNews.headlines.titlePrefix.");
});

test("job notification defaults to the watch triage link or else the desk lead, explicit links still work, and black-swan operations use build lead", async () => {
  const root = fixture(), entry = join(root, "client.ts"), log = join(root, "sends.jsonl");
  writeFileSync(entry, `import {appendFileSync} from "node:fs";
    const r=JSON.parse(await Bun.stdin.text());
    appendFileSync(${JSON.stringify(log)},JSON.stringify(r.params.arguments)+"\\n");
    console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{structuredContent:{ok:true}}}));`);
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ lead, buildLead,
    coplora: { url: "https://board.example.org", host: "example-host", entry, keyFile: join(root, "unopened.key") } }));
  expect(await run(root, ["scripts/job-notify.ts"], "Synthetic job issue.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  expect(await run(root, ["scripts/job-notify.ts", buildLead], "Synthetic override.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  const result = await run(root, ["-e", `const {config}=await import("./src/config"); const {transports}=await import("./src/black-swan/watch");
    const io=transports(config().buildLead), signal=AbortSignal.timeout(5000);
    console.log(await io.lead("Synthetic health issue.",signal));
    console.log(await io.deliver("Synthetic verdict.","",{deliverTo:"lead"},signal));`]);
  expect(result).toEqual({ code: 0, out: "accepted\naccepted", err: "" });
  const sends = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(sends.map(s => s.engine)).toEqual(["claude", "codex", "codex", "claude"]);
  expect(sends.map(s => s.id)).toEqual([lead, buildLead, buildLead, lead].map(link => link.split("/").at(-1)));
  const watchTriage = "https://board.example.org/hosts/example-host/codex/33333333-3333-3333-3333-333333333333";
  writeFileSync(join(root, "desk.config.json"), JSON.stringify({ lead, buildLead, watchTriage,
    coplora: { url: "https://board.example.org", host: "example-host", entry, keyFile: join(root, "unopened.key") } }));
  expect(await run(root, ["scripts/job-notify.ts"], "Synthetic job issue.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  expect(await run(root, ["scripts/job-notify.ts", lead], "Synthetic override.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  const triaged = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).slice(4);
  expect(triaged.map(s => s.id)).toEqual([watchTriage, lead].map(link => link.split("/").at(-1)));
});

test("a chat link works as lead, build lead and triage seat: --json prints the chat and job notices send by chat", async () => {
  const root = fixture(), entry = join(root, "client.ts"), log = join(root, "sends.jsonl");
  const chatLead = "https://board.example.org/chat/4242", chatBuild = "https://board.example.org/chat/4343", chatTriage = "https://board.example.org/chat/4444";
  writeFileSync(entry, `import {appendFileSync} from "node:fs";
    const r=JSON.parse(await Bun.stdin.text());
    appendFileSync(${JSON.stringify(log)},JSON.stringify(r.params.arguments)+"\\n");
    console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,result:{structuredContent:{ok:true}}}));`);
  const write = (extra: Record<string, unknown>) => writeFileSync(join(root, "desk.config.json"), JSON.stringify({ lead: chatLead, buildLead: chatBuild, ...extra,
    coplora: { url: "https://board.example.org", host: "example-host", entry, keyFile: join(root, "unopened.key") } }));
  write({});
  expect(await run(root, ["scripts/lead.ts"])).toEqual({ code: 0, out: chatLead, err: "" });
  expect(await run(root, ["scripts/lead.ts", "--json"])).toEqual({ code: 0, out: '{"chat":4242}', err: "" });
  expect(await run(root, ["scripts/lead.ts", "--build", "--json"])).toEqual({ code: 0, out: '{"chat":4343}', err: "" });
  expect(await run(root, ["scripts/job-notify.ts"], "Synthetic job issue.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  expect(await run(root, ["scripts/job-notify.ts", chatBuild], "Synthetic override.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  write({ watchTriage: chatTriage });
  expect(await run(root, ["scripts/job-notify.ts"], "Synthetic triage issue.")).toEqual({ code: 0, out: '{"state":"accepted"}', err: "" });
  const sends = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(sends.map(({ text, ...rest }) => rest)).toEqual([{ chat: 4242 }, { chat: 4343 }, { chat: 4444 }]);
  for (const value of [`${chatLead}/`, "https://board.example.org/chat/0042", "https://other.example.org/chat/4242"]) {
    write({ lead: value });
    expect((await run(root, ["scripts/lead.ts"])).code).toBe(1);
  }
});
