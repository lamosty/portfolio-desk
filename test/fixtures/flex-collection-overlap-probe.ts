import { expect, mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!, root = join(import.meta.dir, "../.."), script = join(root, "scripts/refresh-flex.ts");
const preload = join(import.meta.dir, "flex-refresh-worker-mocks.ts");
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "absent"); process.env.DESK_ENV_FILE = join(dir, "absent.env");
process.env.FLEX_TOKEN = "synthetic"; process.env.FLEX_QUERY_ID = "111"; process.env.FLEX_TRADES_QUERY_ID = "222";
const NativeDate = Date, now = NativeDate.parse("2026-10-10T07:30:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
fs.mkdirSync(join(dir, "flex/refresh"), { recursive: true });
const file = join(dir, "flex/refresh/2026-10-10.json"), lock = join(dir, "flex/refresh.lock"), marker = join(dir, "collection-held.json");
const originalRead = fs.readFileSync, originalWrite = fs.writeFileSync;
const control = (mode: string) => originalWrite(join(dir, "control.json"), JSON.stringify({ mode, now: "2026-10-10T07:30:00Z", report: "20261009" }));
control("collection-held");
const initial = { day: "2026-10-10", startedAt: "2026-10-10T04:30:00Z", deadline: "2026-10-10T04:52:00Z", status: "failed", collections: [],
  results: [{ kind: "account", status: "complete" }, { kind: "trades", status: "failed" }] };
originalWrite(file, JSON.stringify(initial));
originalWrite(file.replace(".json", "-trades-request.json"), JSON.stringify({ day: initial.day, reference: "2002" }));
const statement = '<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20251001" toDate="20261002"><AccountInformation currency="USD"/><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>';
for (const name of ["latest.xml", "trades-latest.xml"]) originalWrite(join(dir, "flex", name), statement);
let trigger = true, heldStatus = "", collector: ReturnType<typeof Bun.spawn> | undefined;
const keepAlive = setInterval(() => {}, 1000);
mock.module("node:fs", () => ({ ...fs, readFileSync: ((path: any, ...args: any[]) => {
  const value = (originalRead as any)(path, ...args);
  if (String(path) === file && trigger) {
    trigger = false;
    // startFlexRefresh has read N=0. Before that stale read returns, a separate
    // locked collector claims N+1 and starts retrieval. The starter must not erase it.
    collector = Bun.spawn(["flock", "-n", lock, process.execPath, "--preload", preload, script, "--collect-trades-worker"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const until = NativeDate.now() + 3000, sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(marker) && NativeDate.now() < until) Atomics.wait(sleeper, 0, 0, 10);
    if (!fs.existsSync(marker)) throw Error("Synthetic collector did not reach retrieval");
    heldStatus = originalRead(file, "utf8");
  }
  return value;
}) as typeof fs.readFileSync }));
const cp = await import("node:child_process"), originalSpawn = cp.spawn;
const exits: Promise<number | null>[] = [];
mock.module("node:child_process", () => ({ ...cp, spawn: ((command: string, args: string[], options: any) => {
  const workerArgs = [...args], index = workerArgs.indexOf(process.execPath);
  workerArgs.splice(index + 1, 0, "--preload", preload);
  const child = originalSpawn(command, workerArgs, options);
  exits.push(new Promise(resolve => child.once("exit", resolve)));
  return child;
}) as typeof cp.spawn }));
let heldPid: number | undefined;
try {
  const { startFlexRefresh } = await import("../../src/data/flex-refresh");
  startFlexRefresh(true);
  heldPid = JSON.parse(originalRead(marker, "utf8")).pid;
  expect(await exits[0]).toBe(1); // The explicit worker failed busy before claiming anything.
  expect(originalRead(file, "utf8")).toBe(heldStatus);
  expect(JSON.parse(heldStatus).collections).toHaveLength(1);
  const command = originalRead(`/proc/${heldPid}/cmdline`, "utf8").split("\0");
  expect(command).toContain(script); expect(command).toContain("--collect-trades-worker");
  process.kill(heldPid!, "SIGTERM"); heldPid = undefined;
  await collector!.exited; // Interrupted after the durable claim, before any later save.
  expect(JSON.parse(originalRead(file, "utf8")).collections).toHaveLength(1);
  control("pending-forever");
  startFlexRefresh(true); await exits[1];
  expect(JSON.parse(originalRead(file, "utf8")).collections).toHaveLength(1); // Retry kept consumed N+1.
  const collect = async () => {
    const child = Bun.spawn(["flock", "-n", lock, process.execPath, "--preload", preload, script, "--collect-trades-worker"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text(); expect(await child.exited).toBe(0); return JSON.parse(out);
  };
  expect((await collect()).status).toBe("failed");
  const requests = originalRead(join(dir, "requests.jsonl"), "utf8");
  expect((await collect()).status).toBe("limit_reached");
  expect(originalRead(join(dir, "requests.jsonl"), "utf8")).toBe(requests);
  expect(JSON.parse(originalRead(file, "utf8")).collections).toHaveLength(2);
  console.log(JSON.stringify({ passed: true }));
} finally {
  try {
    if (heldPid) {
      const command = originalRead(`/proc/${heldPid}/cmdline`, "utf8").split("\0");
      if (command.includes(script) && command.includes("--collect-trades-worker")) process.kill(heldPid, "SIGTERM");
    }
  } finally { clearInterval(keepAlive); }
}
