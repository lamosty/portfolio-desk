import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("eval replays external packs durably with explicit Claude effort, literal tokens, failures and blinded answers", async () => {
  const source = resolve(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "desk-eval-test-"));
  const root = join(dir, "repo");
  for (const sub of ["scripts", "ops"]) mkdirSync(join(root, sub), { recursive: true });
  // run-engine.sh sources ops/shell-env.sh, so the copy needs both.
  for (const file of ["AGENTS.md", "scripts/eval.sh", "scripts/engine-home.ts", "ops/run-engine.sh", "ops/shell-env.sh"]) writeFileSync(join(root, file), readFileSync(join(source, file)));
  symlinkSync(join(source, "node_modules"), join(root, "node_modules"));
  for (const command of [["git", "init", "-q"], ["git", "add", "--", "AGENTS.md"], ["git", "-c", "user.name=Eval test", "-c", "user.email=eval@example.invalid", "commit", "-qm", "test fixture"]]) {
    expect(Bun.spawnSync(command, { cwd: root, env: { ...process.env, HOME: dir } }).exitCode).toBe(0);
  }
  const pack = join(dir, "pack"), data = join(dir, "data"), bin = join(dir, ".local/bin"), counter = join(dir, "requests.jsonl");
  mkdirSync(join(pack, "cases/case-01/evidence"), { recursive: true }); mkdirSync(bin, { recursive: true });
  writeFileSync(join(pack, "owner.md"), "Synthetic shared owner fixture.");
  writeFileSync(join(pack, "cases/case-01/question.md"), "Make a sized synthetic call.");
  writeFileSync(join(pack, "cases/case-01/context.md"), "Synthetic observation cutoff.");
  writeFileSync(join(pack, "cases/case-01/evidence/capture.json"), '{"outputs":1,"startedAt":"2026-09-26T14:00:00Z"}');
  writeFileSync(join(pack, "cases/case-01/evidence/01-data.json"), '{"request":{"name":"account"},"response":{"content":[{"type":"text","text":"Synthetic facts."}]}}');
  for (const engine of ["codex", "claude"]) writeFileSync(join(bin, engine), `#!/usr/bin/env bun
import {appendFileSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2);if(args.includes("--version")){console.log("fixture 1");process.exit(0);}
appendFileSync(process.env.FIXTURE_COUNTER,JSON.stringify({cwd:process.cwd(),args})+"\\n");
if(["OPENAI_API_KEY","CODEX_API_KEY","ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_BASE_URL"].some(k=>process.env[k])) process.exit(19);
const input=await Bun.stdin.text();if(!input.includes("Synthetic shared owner fixture.")) process.exit(8);
if(${JSON.stringify(engine)}==="codex") {
 writeFileSync(args[args.indexOf("--output-last-message")+1],"Engine: fixture\\n\\nSized synthetic call.");
 console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:11,cached_input_tokens:3,output_tokens:7}}));
} else {
 const failed=process.env.FIXTURE_FAIL==="yes";
 console.log(JSON.stringify({is_error:failed,result:failed?"Limit reached":"Model: fixture\\n\\nSized synthetic call.",usage:{input_tokens:2,cache_read_input_tokens:3,cache_creation_input_tokens:5,output_tokens:7},modelUsage:{"fixture-model":{}}}));
 if(failed) process.exit(1);
}
`, { mode: 0o755 });
  try {
    const runs: any[] = [];
    for (const [engine, fail] of [["codex", "no"], ["claude", "no"], ["claude", "yes"]]) {
      const child = Bun.spawn(["bash", join(root, "scripts/eval.sh"), "run", engine, "fixture-model", engine === "codex" ? "high" : "xhigh", pack], {
        cwd: root, env: { ...process.env, HOME: dir, DESK_DATA_DIR: data, FIXTURE_COUNTER: counter, FIXTURE_FAIL: fail,
          OPENAI_API_KEY: "synthetic-api-value", CODEX_API_KEY: "synthetic-api-value", ANTHROPIC_API_KEY: "synthetic-api-value", ANTHROPIC_AUTH_TOKEN: "synthetic-api-value", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" }, stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(stderr).toBe(""); expect(await child.exited).toBe(fail === "yes" ? 1 : 0);
      const output = stdout.match(/^results: (.+)$/m)![1], run = JSON.parse(readFileSync(join(output, "run.json"), "utf8")); runs.push(run);
      expect(run.completed).toBe(fail === "no"); expect(run.cases).toHaveLength(1);
      expect(run.cases[0].marketDataCredits).toBe(0);
      expect(run.cases[0].tokens).toEqual(engine === "codex" ? { input: 11, cached: 3, output: 7 } : { input: 10, cached: 3, output: 7 });
      if (engine === "codex") expect(run.cases[0].bootstrap).toContain("skills.include_instructions=false");
      if (engine === "claude") expect(run.cases[0].bootstrap.slice(0, 8)).toEqual(["claude", "-p", "--safe-mode", "--model", "fixture-model", "--effort", "xhigh", "--output-format"]);
      const files = readdirSync(run.judgeDir); expect(files).toEqual(fail === "yes" ? [] : ["case-01.md"]);
      if (fail === "no") expect(readFileSync(join(run.judgeDir, "case-01.md"), "utf8")).toBe("Sized synthetic call.\n");
      expect(readdirSync(output).filter(name => name.startsWith(".session-"))).toEqual([]);
    }
    expect(new Set(runs.map(run => run.cases[0].promptHash)).size).toBe(1);
    const requests = readFileSync(counter, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(requests).toHaveLength(3); // Failed Claude attempt is never retried.
    // The programs name this folder in the request, so it lies outside the user's own folders.
    expect(requests.map(r => r.cwd.includes("/desk-eval-session-") && !r.cwd.startsWith(dir))).toEqual([true, true, true]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15000);
