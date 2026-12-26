import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthFindings, providerErrorRow, readLogTail, sweepHealth } from "../src/health-sweep";

async function probe(...args: string[]): Promise<any> {
  const proc = Bun.spawn(["bun", "test/fixtures/earnings-flood-probe.ts", ...args], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

test("account asks for results dates only for active US stocks, with or without weights", async () => {
  const r = await probe("account");
  expect(r.withWeights).toEqual(["/v1/stocks/earnings/AAA/"]);
  // The second reading has no NAV, so both zero-value lines carry a null weight.
  expect(r.weights.every(([, w]: [string, number | null]) => w === null)).toBe(true);
  expect(r.nullWeights).toEqual(["/v1/stocks/earnings/AAA/"]);
});

for (const status of [400, 404]) test(`an HTTP ${status} refusal of results dates is remembered for seven days, refresh included`, async () => {
  const r = await probe("refusal", String(status));
  expect(r.first).toContain(String(status));
  expect(r.second).toBe(r.first);
  expect(r.sixDays).toBe(r.first);
  expect(r.afterSecond).toBe(1);
  expect(r.afterSixDays).toBe(1);
  expect(r.afterSevenDays).toBe(2);
  expect(r.mode600).toBe(true);
  expect(r.saved).toEqual(["ZZZQ"]);
});

test("an HTTP 500 from the results-dates endpoint is not remembered", async () => {
  const r = await probe("refusal", "500");
  expect(r.first).toContain("500");
  expect(r.afterSecond).toBe(2);
  expect(r.saved).toEqual([]);
});

test("a remembered refusal still lets cached rows answer, cache-only or fresh", async () => {
  const r = await probe("cached");
  expect(r.fetched).toBe(1);
  expect(r.refused).toContain("400");
  expect(r.fresh).toBe(1);
  expect(r.cacheOnly).toBe(1);
  // A refresh is still answered from memory, without a new request.
  expect(r.again).toBe(r.refused);
  expect(r.requests).toBe(r.afterRefusal);
});

const now = "2026-12-05T21:00:00Z";
const logRoot = () => { const r = mkdtempSync(join(tmpdir(), "desk-provider-errors-")); mkdirSync(join(r, "logs")); return r; };
const line = (minutesAgo: number, path: string, status: number) =>
  JSON.stringify({ at: new Date(Date.parse(now) - minutesAgo * 60_000).toISOString(), id: "x", path, status, consumed: 1 }) + "\n";

test("the provider row stops on a flood of refusals and reads current on a quiet day", () => {
  const flood = logRoot(), quiet = logRoot();
  let a = "", b = "";
  for (let m = 0; m < 1400; m += 10) {
    a += line(m, "/v1/stocks/earnings/ZZZ.ESC/", 400) + line(m, "/v1/stocks/earnings/ZZZR.RST/", 400) + line(m, "/v1/stocks/quotes/AAA/", 203);
    b += line(m, "/v1/stocks/quotes/AAA/", 203) + line(m, "/v1/stocks/earnings/AAA/", 203);
    // Bar collectors' "no data" answers are normal and never count.
    b += line(m, "/v1/stocks/candles/D/ZZZQ/", 404);
  }
  b += line(5, "/v1/stocks/earnings/ZZZ.ESC/", 400) + line(6, "/v1/stocks/quotes/ZZZQ/", 404) + line(7, "/v1/stocks/quotes/AAA/", 0);
  writeFileSync(join(flood, "logs/marketdata.jsonl"), a);
  writeFileSync(join(quiet, "logs/marketdata.jsonl"), b);
  const stopped = providerErrorRow(flood, now)!;
  expect(stopped.state).toBe("stopped");
  expect(stopped.reason).toBe("More than 10% of market-data answers in the last 24 hours were refusals.");
  expect(providerErrorRow(quiet, now)).toMatchObject({ id: "marketdata-errors", state: "current" });
  expect(sweepHealth(flood, now, [], {}).find(r => r.id === "marketdata-errors")?.state).toBe("stopped");
  expect(providerErrorRow(logRoot(), now)).toBeUndefined();
});

test("a flood seen on two sweeps with different counts is one finding", () => {
  const r = logRoot(), file = join(r, "logs/marketdata.jsonl");
  let a = "";
  for (let m = 60; m < 1400; m += 10) a += line(m, "/v1/stocks/earnings/ZZZ.ESC/", 400) + line(m, "/v1/stocks/quotes/AAA/", 203);
  writeFileSync(file, a);
  const first = healthFindings([providerErrorRow(r, now)!]);
  for (let m = 0; m < 60; m += 5) appendFileSync(file, line(m, "/v1/stocks/earnings/ZZZ.ESC/", 400));
  const row = providerErrorRow(r, now)!;
  expect(row.state).toBe("stopped");
  expect(first.lines).toHaveLength(1);
  expect(healthFindings([row], first.signatures).lines).toHaveLength(0);
});

test("a refusal flood on candles flags, while candle 404s never count", () => {
  const limited = logRoot(), missing = logRoot();
  let a = "", b = "";
  for (let m = 0; m < 1400; m += 10) {
    a += line(m, "/v1/stocks/candles/D/AAA/", 429) + line(m, "/v1/stocks/bulkcandles/D/", 429) + line(m, "/v1/stocks/quotes/AAA/", 203);
    b += line(m, "/v1/stocks/candles/D/ZZZQ/", 404) + line(m, "/v1/stocks/bulkcandles/D/", 404) + line(m, "/v1/stocks/quotes/AAA/", 203);
  }
  writeFileSync(join(limited, "logs/marketdata.jsonl"), a);
  writeFileSync(join(missing, "logs/marketdata.jsonl"), b);
  expect(providerErrorRow(limited, now)?.state).toBe("stopped");
  expect(providerErrorRow(missing, now)?.state).toBe("current");
});

test("the provider row reads only the last day's tail of a long log", () => {
  const r = logRoot(), file = join(r, "logs/marketdata.jsonl");
  let old = "";
  for (let i = 0; i < 20_000; i++) old += line(3 * 1440 + i, "/v1/stocks/earnings/ZZZ.ESC/", 400);
  writeFileSync(file, old);
  for (let m = 0; m < 600; m += 10) appendFileSync(file, line(m, "/v1/stocks/quotes/AAA/", 203));
  const tail = readLogTail(file, Date.parse(now) - 864e5);
  expect(tail.rows).toHaveLength(60);
  expect(tail.bytesRead).toBeLessThan(statSync(file).size / 4);
  expect(providerErrorRow(r, now)).toMatchObject({ state: "current" });
});
