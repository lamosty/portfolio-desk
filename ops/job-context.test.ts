import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("run-job accepts the nested prompt file, retains private logs and delivers dated evidence on stdin", async () => {
  const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-job-context-")), bin = join(dir, "bin");
  mkdirSync(bin);
  const context = join(dir, "context.md"), data = join(dir, "data");
  writeFileSync(context, "Synthetic dated evidence: 2026-10-01T07:00:00Z\n");
  writeFileSync(join(bin, "timeout"), '#!/usr/bin/env bun\nconsole.log(JSON.stringify({args:process.argv.slice(3),input:await Bun.stdin.text(),clientId:process.env.DESK_IBKR_CLIENT_ID}));\n', { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "jobs/personas/trader.md", context], {
      env: { ...process.env, PATH: bin + ":" + process.env.PATH, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "207", DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-6-luna", DESK_JOB_EFFORT: "high" }, stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);
    const logs = readdirSync(join(data, "logs")).filter((f) => f.endsWith(".log"));
    expect(logs.length).toBe(1);
    expect(logs[0]!.startsWith("job-personas-trader-")).toBe(true);
    const result = JSON.parse(readFileSync(join(data, "logs", logs[0]!), "utf8"));
    expect(result.input).toBe("Synthetic dated evidence: 2026-10-01T07:00:00Z\n");
    expect(result.args.at(-1)).toBe("Configured agent: Codex / gpt-6-luna. Use this exact label in every log_idea model field.\n\nConfigured reasoning effort: high.\n\n" + readFileSync(join(root, "jobs/personas/trader.md"), "utf8").trimEnd());
    expect(result.args).toContain('model_reasoning_effort="high"');
    const cli = Bun.TOML.parse(result.args.find((arg: string) => arg.startsWith("mcp_servers=")));
    expect((cli as any).mcp_servers.desk.env_vars).toContain("DESK_IBKR_CLIENT_ID");
    expect((cli as any).mcp_servers.desk.env).toBeUndefined();
    expect(result.clientId).toBe("207");
    const second = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "personas/trader", context], {
      env: { ...process.env, PATH: bin + ":" + process.env.PATH, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "207", DESK_JOB_ENGINE: "codex", DESK_JOB_MODEL: "gpt-6-luna", DESK_JOB_EFFORT: "high" }, stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text()]);
    expect(await second.exited).toBe(0);
    expect(readdirSync(join(data, "logs")).filter((f) => f.endsWith(".log")).length).toBe(2);
    expect(JSON.parse(readFileSync(join(data, "logs", logs[0]!), "utf8")).input).toBe("Synthetic dated evidence: 2026-10-01T07:00:00Z\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Claude wildcard receives a large dated capture on stdin, xhigh effort and JSON usage output", async () => {
  const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-wildcard-context-")), bin = join(dir, "bin");
  mkdirSync(bin);
  const context = join(dir, "context.md"), data = join(dir, "data");
  writeFileSync(context, "Synthetic shared wildcard evidence.\n"+"Public evidence.\n".repeat(10000));
  writeFileSync(join(bin, "timeout"), '#!/usr/bin/env bun\nconsole.log(JSON.stringify({args:process.argv.slice(3),input:await Bun.stdin.text(),result:"Synthetic proposal finished",usage:{input_tokens:100,output_tokens:20}}));\n', { mode: 0o755 });
  try {
    const child = Bun.spawn(["bash", join(root, "scripts/run-job.sh"), "personas/wildcard", context], {
      env: { ...process.env, PATH: bin + ":" + process.env.PATH, DESK_DATA_DIR: data, DESK_IBKR_CLIENT_ID: "205", DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "claude-sonnet-5-5", DESK_JOB_EFFORT: "xhigh" }, stdout: "pipe", stderr: "pipe",
    });
    await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);
    const logs = readdirSync(join(data,"logs")).filter(f=>f.endsWith(".log"));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.startsWith("job-personas-wildcard-claude-sonnet-5-5-")).toBe(true);
    const result = JSON.parse(readFileSync(join(data,"logs",logs[0]!),"utf8"));
    expect(result.args.slice(-4)).toEqual(["--effort","xhigh","--output-format","json"]);
    expect(result.args[result.args.indexOf("-p")+1]).toBe("--mcp-config");
    expect(result.input).toBe("Configured agent: Claude / claude-sonnet-5-5. Use this exact label in every log_idea model field.\n\nConfigured reasoning effort: xhigh.\n\nSynthetic shared wildcard evidence.\n"+"Public evidence.\n".repeat(9999)+"Public evidence.\n\n"+readFileSync(join(root,"jobs/personas/wildcard.md"),"utf8").trimEnd()+"\n");
    expect(result.usage).toEqual({input_tokens:100,output_tokens:20});
    const rows = readFileSync(join(data,"logs/runs.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({engine:"claude",model:"claude-sonnet-5-5",effort:"xhigh",exitCode:0});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
