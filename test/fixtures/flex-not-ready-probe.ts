import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The morning refresh meets IBKR 1003 (statement not ready) on both requests.
// mode "ready": the later retry gets the statement. mode "still-not-ready": it meets 1003 again.
const dir = process.argv[2]!, mode = process.argv[3]!;
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "absent"); process.env.DESK_ENV_FILE = join(dir, "absent.env");
process.env.FLEX_TOKEN = "synthetic"; process.env.FLEX_QUERY_ID = "111"; process.env.FLEX_TRADES_QUERY_ID = "222";
const NativeDate = Date;
let now = NativeDate.parse("2026-10-10T04:30:00Z"); // 06:30 Berlin.
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
globalThis.setTimeout = ((fn: () => void, ms: number) => { now += ms; queueMicrotask(fn); return 1; }) as unknown as typeof setTimeout;
const statement = (to: string) => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20251001" toDate="${to}"><AccountInformation currency="EUR"/><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>`;
mkdirSync(join(dir, "flex/refresh"), { recursive: true });
const file = join(dir, "flex/refresh/2026-10-10.json");
writeFileSync(file, JSON.stringify({ day: "2026-10-10", startedAt: new Date().toISOString(), deadline: new Date(now + 1320_000).toISOString(), status: "running" }));
const original = statement("20261002");
writeFileSync(join(dir, "flex/latest.xml"), original); writeFileSync(join(dir, "flex/trades-latest.xml"), original);
const calls: { step: string; q: string; phase: string; at: number }[] = [];
let phase = "morning";
const notReady = new Response("<FlexStatementResponse><Status>Fail</Status><ErrorCode>1003</ErrorCode></FlexStatementResponse>");
globalThis.fetch = (async (input: any) => {
  const url = new URL(String(input)), step = url.pathname.split("/").at(-1)!, q = url.searchParams.get("q")!;
  calls.push({ step, q, phase, at: now });
  if (step === "SendRequest") {
    if (phase === "morning" || mode === "still-not-ready") return notReady.clone();
    return new Response(`<FlexStatementResponse><Status>Success</Status><ReferenceCode>${q === "111" ? "1001" : "2002"}</ReferenceCode></FlexStatementResponse>`);
  }
  return new Response(statement("20261009"));
}) as typeof fetch;
const { runFlexRefresh, retryNotReadyRefresh, statementCoverage } = await import("../../src/data/flex-refresh");

await runFlexRefresh(file);
const morning = JSON.parse(readFileSync(file, "utf8"));
expect(morning.status).toBe("failed");
expect(morning.responses.filter((r: { step: string; code?: string }) => r.step === "SendRequest" && r.code === "1003")).toHaveLength(2);
expect(statementCoverage().note).toContain("IBKR had not prepared the statement yet");

phase = "retry";
now = NativeDate.parse("2026-10-10T07:30:00Z"); // The 09:30 Berlin trades collection.
const retry = await retryNotReadyRefresh(file);
const after = JSON.parse(readFileSync(file, "utf8"));
expect(after.autoRetriedAt).toBe(new NativeDate(NativeDate.parse("2026-10-10T07:30:00Z")).toISOString());
const retryCalls = calls.filter(c => c.phase === "retry"), tradesAt = retryCalls.findIndex(c => c.step === "SendRequest" && c.q === "222");
expect(retryCalls.filter(c => c.step === "SendRequest").map(c => c.q)).toEqual(["111", "222"]); // One account and one trades request, as in the morning.
expect(retryCalls[tradesAt]!.at - retryCalls[tradesAt - 1]!.at).toBeGreaterThanOrEqual(1100); // The morning's one-request-per-second pacing.
if (mode === "ready") {
  expect(retry.status).toBe("complete"); expect(after.status).toBe("complete");
  expect(readFileSync(join(dir, "flex/latest.xml"), "utf8")).toBe(statement("20261009"));
} else {
  expect(retry.status).toBe("failed"); expect(after.status).toBe("failed");
  expect(readFileSync(join(dir, "flex/latest.xml"), "utf8")).toBe(original);
  expect(statementCoverage().note).toContain("No automatic retry today.");
}

// The 12:30 collection never retries again, whatever the first retry found.
phase = "again";
now = NativeDate.parse("2026-10-10T10:30:00Z");
expect((await retryNotReadyRefresh(file)).status).toBe("not_needed");
expect(calls.filter(c => c.phase === "again")).toHaveLength(0);
console.log(JSON.stringify({ passed: true }));
