import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { privateRead, savePrivate } from "../scripts/exam-core";
import { replayReady } from "../scripts/exam-engine";

test("Claude replay readiness refuses missing MCPs and any shell or web tools", () => {
  const init = { type: "system", subtype: "init", mcp_servers: [{ name: "desk", status: "connected" }, { name: "coplora", status: "connected" }], tools: ["mcp__desk__quotes", "mcp__coplora__topic"] };
  expect(replayReady(init)).toBe(true);
  expect(replayReady({ ...init, tools: [] })).toBe(false);
  expect(replayReady({ ...init, mcp_servers: [{ name: "desk", status: "failed" }] })).toBe(false);
  expect(replayReady({ ...init, tools: [...init.tools, "Bash"] })).toBe(false);
  expect(replayReady({ ...init, tools: [...init.tools, "WebSearch"] })).toBe(false);
});

test("exam engines use isolated evaluation bootstrap, retain usage and refuse incomplete provider answers", async () => {
  const root = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-exam-engine-test-")), bin = join(dir, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const fixture = `#!${process.execPath}
import {readdirSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2), input=await Bun.stdin.text();
if(["OPENAI_API_KEY","CODEX_API_KEY","ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_BASE_URL"].some(k=>process.env[k])) process.exit(19);
if(!input.includes("Synthetic owner question")) process.exit(20);
const gateEnv = process.env.DESK_GATES === "reply" && process.env.DESK_GATES_ROOT === process.env.EXAM_FIXTURE_ROOT &&
  process.env.DESK_GATES_NOW === "2031-06-02T14:30:00Z" && process.env.DESK_GATES_DIR === process.env.EXAM_FIXTURE_GATES;
const settings = args.includes("exec") ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
writeFileSync(process.env.EXAM_FIXTURE_ARGS,JSON.stringify({args,cwd:process.cwd(),gateEnv,settings,email:process.env.CLAUDE_CODE_USER_EMAIL,settingsFiles:readdirSync(settings)}));
const failed=process.env.EXAM_FIXTURE_FAIL==="yes";
if(args.includes("exec")) {
  writeFileSync(args[args.indexOf("--output-last-message")+1],"Synthetic answer.",{mode:0o600});
  console.log(JSON.stringify({type:failed?"turn.failed":"turn.completed",usage:{input_tokens:11,cached_input_tokens:3,output_tokens:7}}));
} else {
  console.log(JSON.stringify({type:"system",subtype:"init",mcp_servers:[{name:"desk",status:"connected"},{name:"coplora",status:"connected"}],tools:["mcp__desk__quotes","mcp__coplora__topic"]}));
  console.log(JSON.stringify({type:"result",is_error:failed,result:failed?"Synthetic provider failure":"Synthetic answer.",usage:{input_tokens:2,cache_read_input_tokens:3,cache_creation_input_tokens:5,output_tokens:7},modelUsage:{"synthetic-confirmed":{}}}));
}
if(failed) process.exit(1);
`;
  for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), fixture, { mode: 0o700 });
  try {
    for (const [engine, failed, projectionFailed] of [["claude", false, false], ["codex", false, false], ["claude", true, false], ["codex", true, false], ["claude", false, true]] as const) {
      const output = join(dir, `${engine}-${failed}-${projectionFailed}`); mkdirSync(output, { mode: 0o700 });
      const request = join(output, "request.json"), argsFile = join(output, "args.json");
      const trace = join(output, "calls.jsonl"), gatesDir = join(output, "gates"), projection = { code: "current compactWhatsNew", compacted: true, charactersBefore: 70000, charactersAfter: 4000,
        ...(projectionFailed ? { error: "Synthetic frozen shape mismatch" } : {}) };
      writeFileSync(trace, [
        { order: 1, name: "desk:whats_new", match: "compatible", evidence: true, projection },
        { order: 2, name: "desk:read_notes", match: "missing", evidence: true, arguments: { symbol: "SYNTA" } },
        { order: 3, name: "desk:write_note", match: "acknowledged", evidence: false, arguments: { body: "Synthetic new answer." } },
        { order: 4, name: "coplora:send", match: "acknowledged", evidence: false, arguments: { text: "Synthetic replay message." } },
      ].map(c => JSON.stringify(c)).join("\n") + "\n", { mode: 0o600 });
      savePrivate(request, { choice: { engine, model: "synthetic-requested", effort: "xhigh" }, directory: output, root,
        instructions: "Synthetic desk instructions.", prompt: "Synthetic owner question.", replay: { caseFile: "/tmp/synthetic-case.json", catalogFile: "/tmp/synthetic-catalog.json", trace, asOf: "2031-06-02T14:30:00Z", gatesDir } });
      const child = Bun.spawn([process.execPath, join(root, "scripts/exam-engine.ts"), request], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EXAM_FIXTURE_ARGS: argsFile, EXAM_FIXTURE_FAIL: failed ? "yes" : "no", EXAM_FIXTURE_ROOT: root, EXAM_FIXTURE_GATES: gatesDir,
          CLAUDE_CODE_OAUTH_TOKEN: "synthetic-login-value", CLAUDE_CODE_USER_EMAIL: "synthetic@example.invalid", OPENAI_API_KEY: "synthetic-api-value", CODEX_API_KEY: "synthetic-api-value", ANTHROPIC_API_KEY: "synthetic-api-value", ANTHROPIC_AUTH_TOKEN: "synthetic-api-value", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" }, stdout: "ignore", stderr: "ignore",
      });
      expect(await child.exited).toBe(failed || projectionFailed ? 1 : 0);
      const record = privateRead(join(output, "run.json")), invocation = JSON.parse(readFileSync(argsFile, "utf8"));
      expect(record.completed).toBe(!failed && !projectionFailed); expect(record.effort).toBe("xhigh");
      expect(record.replayProjections).toEqual([{ order: 1, name: "desk:whats_new", ...projection }]);
      expect(record.replayCoverage).toMatchObject({ totalCalls: 4, readCalls: 2, capturedReadCalls: projectionFailed ? 0 : 1,
        valid: !projectionFailed, uncapturedCalls: [{ order: 2, tool: "desk:read_notes", arguments: { symbol: "SYNTA" } }] });
      if (projectionFailed) expect(record.replayProjectionFailed).toBe(true);
      expect(invocation.cwd.startsWith(join(output, ".session-"))).toBe(true);
      // An empty settings folder, so neither program adds private global text; it is gone afterwards.
      expect(invocation.settingsFiles).toEqual(engine === "codex" ? ["auth.json"] : []);
      expect(existsSync(invocation.settings)).toBe(false);
      if (engine === "codex") expect(invocation.args).toContain("skills.include_instructions=false");
      expect(record.elapsedSeconds).toBeGreaterThanOrEqual(0);
      if (engine === "claude") {
        expect(invocation.email).toBeUndefined();
        expect(invocation.args).not.toContain("--safe-mode");
        expect(invocation.args).not.toContain("--no-session-persistence");
        expect(invocation.args[invocation.args.indexOf("--setting-sources") + 1]).toBe("");
        const settings = JSON.parse(invocation.args[invocation.args.indexOf("--settings") + 1]);
        expect(settings.hooks.Stop[0].hooks[0].command).toContain("$DESK_GATES_ROOT/scripts/desk-gates.ts");
        expect(invocation.gateEnv).toBe(true);
        expect(record.replayReady).toBe(true);
        expect(invocation.args).toContain("--strict-mcp-config");
        expect(invocation.args[invocation.args.indexOf("--tools") + 1]).toBe("");
        expect(record.resolvedModel).toBe("synthetic-confirmed");
        expect(record.tokens).toEqual({ input: 10, cached: 3, output: 7 });
      } else {
        expect(invocation.gateEnv).toBe(false);
        expect(invocation.args).toContain('web_search="disabled"'); expect(invocation.args).toContain("features.shell_tool=false");
        if (!failed) expect(record.tokens).toEqual({ input: 11, cached: 3, output: 7 });
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15000);
