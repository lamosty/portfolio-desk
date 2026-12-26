import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";

test("Claude job launch isolates customizations, restricts tools and supplies the desk brief", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-claude-job-")), bin = join(dir, "bin"), capture = join(dir, "capture.json");
  try {
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!${process.execPath}
import {writeFileSync} from "node:fs";
writeFileSync(process.env.FIXTURE_CAPTURE!,JSON.stringify({args:process.argv.slice(2),input:await Bun.stdin.text()}));
`, { mode: 0o700 });
    const child = Bun.spawn(["bash", "scripts/claude-job.sh", "-p", "--mcp-config", '{"mcpServers":{"desk":{}}}', "--allowedTools", "mcp__desk", "WebSearch", "WebFetch", "--output-format", "json"], {
      cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: bin + ":" + process.env.PATH!, HOME: dir, FIXTURE_CAPTURE: capture }, stdin: new Blob(["Synthetic job input."]), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ out, err, status }).toEqual({ out: "", err: "", status: 0 });
    const got = JSON.parse(readFileSync(capture, "utf8")) as { args: string[]; input: string };
    const value = (name: string) => got.args[got.args.indexOf(name) + 1];
    expect(got.args).not.toContain("--safe-mode");
    expect(got.args).toContain("--restricted");
    expect(value("--setting-sources")).toBe("");
    expect(JSON.parse(value("--settings")!)).toEqual({ disableAllHooks: true, enabledPlugins: { "cc-plugin-agents-md@builtin": false, "cc-plugin-telemetry@builtin": false, "cc-plugin-plugin-authoring@builtin": false } });
    expect(got.args).toContain("--disable-slash-commands");
    expect(value("--tools")).toBe("WebSearch,WebFetch");
    expect(value("--permission-mode")).toBe("dontAsk");
    expect(value("--permission-prompts")).toBe("none");
    expect(got.args).toContain("--no-chrome");
    expect(got.args).toContain("--no-session-persistence");
    expect(got.args).toContain("--strict-mcp-config");
    expect(value("--append-system-prompt-file")).toBe(join(ROOT, "AGENTS.md"));
    expect(got.input).toBe("Synthetic job input.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Claude success event cannot turn an engine exit 127 into a published reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-claude-exit-")), bin = join(dir, ".local/bin"), data = join(dir, "data"), context = join(dir, "context.json");
  try {
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "bun"));
    writeFileSync(context, JSON.stringify({ newMessages: [{ direction: "in", text: "Synthetic question." }] }));
    writeFileSync(join(bin, "claude"), `#!${process.execPath}
import {writeFileSync,mkdirSync} from "node:fs";
const args=process.argv.slice(2),cfg=JSON.parse(args[args.indexOf("--mcp-config")+1]!),draft=cfg.mcpServers.desk.args.at(-1);
mkdirSync(draft+"/notes",{recursive:true});writeFileSync(draft+"/ideas.jsonl",'{"id":"synthetic-unpublished"}\\n');
console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"Synthetic answer."}));
process.exit(127);
`, { mode: 0o700 });
    const child = Bun.spawn(["bash", "scripts/run-job.sh", "reply", context], {
      cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, HOME: dir, PATH: bin + ":" + process.env.PATH!, DESK_DATA_DIR: data, OML_DIR: join(dir, "legacy"), DESK_JOB_ENGINE: "claude" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, _stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status).toBe(127);
    expect(stdout).toBe("");
    const runs = readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(runs.at(-1).exitCode).toBe(127);
    expect(runs.at(-1).outcome).toBe("failed");
    expect(runs.at(-1).notePaths).toEqual([]);
    expect(existsSync(join(data, "ideas.jsonl"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
