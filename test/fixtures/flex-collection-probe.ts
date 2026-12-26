import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!, mode = process.argv[3]!;
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "absent"); process.env.DESK_ENV_FILE = join(dir, "absent.env");
process.env.FLEX_TOKEN = "synthetic"; process.env.FLEX_QUERY_ID = "111"; process.env.FLEX_TRADES_QUERY_ID = "222";
const NativeDate = Date;
let now = NativeDate.parse("2026-10-10T05:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
globalThis.setTimeout = ((fn: () => void, ms: number) => { now += ms; queueMicrotask(fn); return 1; }) as unknown as typeof setTimeout;
const statement = (to: string, account = "SYNTHETIC") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="${account}" fromDate="20251001" toDate="${to}"><AccountInformation currency="EUR"/><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>`;
mkdirSync(join(dir, "flex/refresh"), { recursive: true });
const file = join(dir, "flex/refresh/2026-10-10.json"), pending = file.replace(".json", "-trades-request.json");
writeFileSync(file, JSON.stringify({ day: "2026-10-10", startedAt: new Date().toISOString(), deadline: new Date(now + 1320_000).toISOString(), status: "running" }));
const original = statement("20261002");
writeFileSync(join(dir, "flex/latest.xml"), original); writeFileSync(join(dir, "flex/trades-latest.xml"), original);
const calls: { step: string; q: string; phase: string }[] = [];
let phase = "morning", regenerated = false, freshReads = 0;
const fail = (code: string) => new Response(`<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode></FlexStatementResponse>`);
globalThis.fetch = (async (input: any) => {
  const url = new URL(String(input)), step = url.pathname.split("/").at(-1)!, q = url.searchParams.get("q")!;
  calls.push({ step, q, phase });
  if (step === "SendRequest") {
    if (q === "222" && phase !== "morning") regenerated = true;
    return new Response(`<FlexStatementResponse><Status>Success</Status><ReferenceCode>${q === "111" ? "1001" : regenerated ? "3003" : "2002"}</ReferenceCode></FlexStatementResponse>`);
  }
  if (q === "1001") return new Response(statement("20261009"));
  if (phase === "morning" || mode === "pending") return fail("1019");
  if ((mode === "expired" || mode === "invalid-again") && q === "2002") return fail("1017");
  if (mode === "invalid-again") return fail("1017");
  if (mode === "pacing") return fail("1018");
  if (mode === "expired" && freshReads++ === 0) return fail("1019");
  return new Response(statement("20261009", mode === "wrong-account" ? "OTHER-SYNTHETIC" : "SYNTHETIC"));
}) as typeof fetch;
const { runFlexRefresh, runFlexCollection } = await import("../../src/data/flex-refresh");
await runFlexRefresh(file);
const morning = JSON.parse(readFileSync(file, "utf8"));
expect(morning.status).toBe("failed"); expect(morning.tradeRequestPending).toBe(true);
expect(JSON.parse(readFileSync(pending, "utf8")).reference).toBe("2002");
expect(statSync(pending).mode & 0o777).toBe(0o600);
expect(readFileSync(file, "utf8")).not.toContain('"reference"');
expect(calls.filter(c => c.step === "SendRequest" && c.q === "222")).toHaveLength(1);
expect(now).toBeLessThanOrEqual(NativeDate.parse(morning.deadline));
phase = "collection";
now = NativeDate.parse("2026-10-10T07:30:00Z"); // 09:30 Berlin, after the morning deadline.
const first = await runFlexCollection(file);
let status = JSON.parse(readFileSync(file, "utf8"));
expect(status.collections).toHaveLength(1); expect(status.collections[0].responses.length).toBeGreaterThan(0);
expect(status.collections[0].completedAt).toBeDefined();
expect(status.deadline).toBe(morning.deadline);
if (mode === "pending") {
  expect(first.status).toBe("failed");
  expect((await runFlexCollection(file)).status).toBe("failed");
  const count = calls.length;
  expect((await runFlexCollection(file)).status).toBe("limit_reached"); expect(calls).toHaveLength(count);
  status = JSON.parse(readFileSync(file, "utf8"));
  expect(status.collections).toHaveLength(2); expect(status.collectionRefusedAt).toBeDefined();
  expect(existsSync(pending)).toBe(true);
} else if (["wrong-account", "pacing", "invalid-again"].includes(mode)) {
  expect(first.status).toBe("failed"); expect(existsSync(pending)).toBe(true);
  expect(readFileSync(join(dir, "flex/trades-latest.xml"), "utf8")).toBe(original);
} else {
  expect(first.status).toBe("complete"); expect(status.status).toBe("complete");
  expect(existsSync(pending)).toBe(false); expect(status.tradeRequestPending).toBe(false);
  expect(readFileSync(join(dir, "flex/trades-latest.xml"), "utf8")).toBe(statement("20261009"));
  const count = calls.length;
  expect((await runFlexCollection(file)).status).toBe("not_pending"); expect(calls).toHaveLength(count);
}
const freshRequests = calls.filter(c => c.phase === "collection" && c.step === "SendRequest");
expect(freshRequests).toHaveLength(["expired", "invalid-again"].includes(mode) ? 1 : 0);
if (mode === "expired") expect(calls.filter(c => c.phase === "collection" && c.step === "GetStatement").map(c => c.q)).toEqual(["2002", "3003", "3003"]);
expect(readFileSync(file, "utf8")).not.toContain('"reference"');
console.log(JSON.stringify({ passed: true }));
