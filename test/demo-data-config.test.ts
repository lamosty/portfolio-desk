// generateDemoData ends with a state rebuild that reads the desk's time zone through config(), which
// caches its data folder for the whole process. Each case runs in its own process so the cache is fresh.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(script: string, elsewhere: string) {
  const env: Record<string, string> = { ...process.env as Record<string, string>, DESK_DATA_DIR: elsewhere, OML_DIR: join(elsewhere, "sources"), DESK_ENV_FILE: join(elsewhere, "absent.env") };
  delete env.DESK_IBKR_CLIENT_ID;
  return Bun.spawnSync([process.execPath, "-e", script], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
}

test("demo data points an unloaded config at the demo folder, not at the folder DESK_DATA_DIR named", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-demo-config-")); dirs.push(root);
  const elsewhere = join(root, "elsewhere"), demo = join(root, "demo");
  mkdirSync(elsewhere);
  const proc = run(`
    const { generateDemoData } = await import("./scripts/demo-data");
    const { config, loadedDataDir } = await import("./src/config");
    if (loadedDataDir() !== undefined) throw new Error("config loaded too early");
    const out = generateDemoData(${JSON.stringify(demo)}, new Date("2027-04-06T16:00:00Z"));
    console.log(JSON.stringify({ out, dataDir: config().dataDir, env: process.env.DESK_DATA_DIR }));
  `, elsewhere);
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  const got = JSON.parse(proc.stdout.toString().trim().split("\n").at(-1)!);
  expect(got).toEqual({ out: demo, dataDir: demo, env: demo });
  expect(readdirSync(elsewhere)).toEqual([]);
});

test("demo data refuses, writing nothing, when config is already loaded for another folder", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-demo-config-")); dirs.push(root);
  const elsewhere = join(root, "elsewhere"), demo = join(root, "demo");
  mkdirSync(elsewhere); mkdirSync(demo);
  const proc = run(`
    const { config } = await import("./src/config");
    config();
    const { generateDemoData } = await import("./scripts/demo-data");
    try { generateDemoData(${JSON.stringify(demo)}, new Date("2027-04-06T16:00:00Z")); console.log("generated"); }
    catch (e) { console.log("refused: " + e.message); }
  `, elsewhere);
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  expect(proc.stdout.toString()).toContain("refused: Demo data needs a process whose desk config is not yet loaded");
  expect(readdirSync(demo)).toEqual([]);
});

// macOS keeps its temporary folder under /var, a link to /private/var, and the stores refuse a
// linked folder anywhere on a data path. A linked temporary folder here stands in for the Mac.
test("demo data works in the real path when the folder it is given sits behind a link", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-demo-config-")); dirs.push(root);
  const elsewhere = join(root, "elsewhere"), real = join(root, "private-tmp"), linked = join(root, "tmp");
  mkdirSync(elsewhere); mkdirSync(real); symlinkSync(real, linked);
  const proc = run(`
    const { generateDemoData } = await import("./scripts/demo-data");
    const out = generateDemoData(${JSON.stringify(join(linked, "demo"))}, new Date("2027-04-06T16:00:00Z"));
    console.log(JSON.stringify({ out }));
  `, elsewhere);
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  expect(JSON.parse(proc.stdout.toString().trim().split("\n").at(-1)!)).toEqual({ out: join(real, "demo") });
  expect(readdirSync(join(real, "demo")).length).toBeGreaterThan(0);
});
