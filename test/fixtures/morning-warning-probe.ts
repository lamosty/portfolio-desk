import { MACRO_FRED_SERIES, fredReleaseWindow, type Series } from "../../src/data/fred";
import type { WtiFutureCloses } from "../../src/morning-warning";

export const AS_OF = "2026-10-17";
export function series(id: string, units: string, values: [string, number][], frequency = "Daily"): Series {
  return { id, title: `Synthetic ${id}`, units, frequency, obs: values.map(([date, value]) => ({ date, value })) };
}
/** Invented rate changes expanded to every calendar day, matching DFF's seven-day cadence. */
export function effectiveRates(changes: [string, number][]): Series {
  const values: [string, number][] = [];
  let index = 0;
  for (let time = Date.parse(changes[0]![0]); time <= Date.parse(changes.at(-1)![0]); time += 864e5) {
    const date = new Date(time).toISOString().slice(0, 10);
    while (changes[index + 1] && changes[index + 1]![0] <= date) index++;
    values.push([date, changes[index]![1]]);
  }
  return series("DFF", "Percent", values, "Daily, 7-Day");
}
export function warningFixture() {
  return new Map<string, Series>([
    ["DFF", effectiveRates([["2026-07-19", 4.4], ["2026-07-20", 4.6], ["2026-08-01", 4.8], [AS_OF, 4.8]])],
    ["DCOILWTICO", series("DCOILWTICO", "Dollars per Barrel", [101, 102, 103, 104, 105].map((v, i) => [`2026-10-${12 + i}`, v]))],
    ["DGS10", series("DGS10", "Percent", [["2026-10-16", 5.6]])],
    ["BAMLH0A0HYM2", series("BAMLH0A0HYM2", "Percent", [["2026-10-16", 4]], "Daily, Close")],
    ["IC4WSA", series("IC4WSA", "Number", [["2026-10-10", 300_000]], "Weekly, Ending Saturday")],
    ["SAHMREALTIME", series("SAHMREALTIME", "Percentage Points", [["2026-09-01", 0.49]], "Monthly")],
  ]);
}
export function futureFixture(): WtiFutureCloses {
  return { obs: [101, 102, 103, 104, 99.9].map((value, i) => ({ date: `2026-10-${12 + i}`, value })), source: "front-month future", fetchedDay: AS_OF };
}

// Integration uses only invented cache files in the caller's scratch directory. No provider
// mocks can accidentally pass through: the existing cached-only boundary forbids acquisition.
if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("Synthetic scratch directory required");
  process.env.DESK_DATA_DIR = dir;
  process.env.OML_DIR = `${dir}/absent-source`;
  const { setSystemTime } = await import("bun:test");
  setSystemTime(new Date(`${AS_OF}T12:00:00Z`));
  if (process.argv[3] === "reader") {
    const { config } = await import("../../src/config");
    config().ownTermsSources = ["yahoo"];
    const { frontMonthWtiCloses } = await import("../../src/web/prices");
    const { saveRealHistory, realHistory } = await import("../../src/web/market-history");
    const { withCachedData } = await import("../../src/data/access");
    let calls = 0, fail = true;
    const signal = new AbortController().signal;
    globalThis.fetch = (async input => {
      calls++;
      if (fail) throw new Error("Synthetic Yahoo failure");
      if (String(input) !== "https://query1.finance.yahoo.com/v8/finance/chart/CL%3DF?interval=1d&range=3mo") throw new Error("Unexpected URL");
      return Response.json({ chart: { result: [{ meta: { symbol: "CL=F", currency: "USD", exchangeTimezoneName: "America/New_York" },
        timestamp: [12, 13, 14, 15, 16, 17].map(day => Date.parse(`2026-10-${day}T18:00:00Z`) / 1000),
        indicators: { quote: [{ close: [101, 102, 103, 104, 99.9, 150] }] } }] } });
    }) as typeof fetch;
    const missing = await withCachedData(() => frontMonthWtiCloses(signal));
    const missingOnFailure = await frontMonthWtiCloses(signal);
    saveRealHistory("CL=F", "USD", [{ date: "2026-10-15", close: 103 }], "2026-10-16");
    const oldInPage = await withCachedData(() => frontMonthWtiCloses(signal));
    const oldOnFailure = await frontMonthWtiCloses(signal);
    fail = false;
    const fresh = await frontMonthWtiCloses(signal), stored = realHistory("CL=F");
    const callsBeforeCached = calls;
    const reused = await frontMonthWtiCloses(signal);
    // UTC has rolled over, New York has not: today's cache still qualifies.
    setSystemTime(new Date("2026-10-18T00:30:00Z"));
    const reusedAfterUtcMidnight = await frontMonthWtiCloses(signal);
    console.log(JSON.stringify({ missing: missing ?? null, missingOnFailure: missingOnFailure ?? null,
      oldInPage, oldOnFailure, fresh, stored, reused, reusedAfterUtcMidnight, calls, callsBeforeCached }));
    process.exit(0);
  }
  let fetchCalls = 0;
  globalThis.fetch = (async () => { fetchCalls++; throw new Error("Synthetic probe forbids network"); }) as unknown as typeof fetch;
  const { saveRealHistory } = await import("../../src/web/market-history");
  if (process.argv[3] === "future") {
    const { config } = await import("../../src/config");
    config().ownTermsSources = ["yahoo"];
    const f = futureFixture();
    saveRealHistory("CL=F", "USD", f.obs.map(o => ({ date: o.date, close: o.value })), AS_OF);
  }
  const { mkdirSync, writeFileSync, readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const cache = join(dir, "cache/fred");
  mkdirSync(cache, { recursive: true });
  const save = (id: string, data: unknown) => writeFileSync(join(cache, `${id.replace(/[^A-Z0-9_]/gi, "")}.json`), JSON.stringify({ at: 0, start: "2020-01-01", data }));
  const fixture = warningFixture();
  const ids = MACRO_FRED_SERIES.map(s => s.id);
  for (const id of ids) save(id, fixture.get(id) ?? series(id, id === "WALCL" ? "Millions of U.S. Dollars" : "Index", [["2026-10-16", id === "WALCL" ? 120_000 : id === "WTREGEN" ? 10_000 : id === "RRPONTSYD" ? 2 : 100]]));
  save("BOE-RPQB75A", series("RPQB75A", "Millions of Pounds", [["2026-09-30", 100_000]], "Quarterly"));
  save("PBOC-ASSETS-2026", series("PBOC_ASSETS", "100 Million Yuan", [["2026-09-30", 2000]], "Monthly"));
  const window = fredReleaseWindow(AS_OF);
  for (const id of [10, 54, 50, 53, 192, 9]) save(`release-dates-${id}-${window.from}-${window.through}`, []);
  // Fictional EIA product prices share the crude observation date and gallon unit.
  save("DGASNYH", series("DGASNYH", "Dollars per Gallon", [["2026-10-16", 2.5]]));
  save("DHOILNYH", series("DHOILNYH", "Dollars per Gallon", [["2026-10-16", 3]]));
  const before = readdirSync(cache).sort().map((f) => [f, readFileSync(join(cache, f), "utf8")]);
  const { withCachedData } = await import("../../src/data/access");
  const { macro } = await import("../../src/tools");
  const result = await withCachedData(() => macro({ extra: ["ic4wsa", "sahmrealtime", "DGS10"] }));
  const withoutExtra = await withCachedData(() => macro({}));
  const { readWatchSources } = await import("../../src/web/watchers");
  const watchers = await withCachedData(() => readWatchSources(dir, Date.now(), []));
  const after = readdirSync(cache).sort().map((f) => [f, readFileSync(join(cache, f), "utf8")]);
  console.log(JSON.stringify({ warning: result.morningWarning, fedPath: result.fedPath, rows: result.rows, extra: result.extra,
    refiningMargin:result.refiningMargin, netLiquidity: result.netLiquidity, globalLiquidityPresent: !!result.globalLiquidity,
    releaseCalendarPresent: !!result.releaseCalendar, errors: result.errors ?? [], fetchCalls,
    cacheUnchanged: JSON.stringify(before) === JSON.stringify(after), withoutExtra: withoutExtra.morningWarning, switch2022: watchers.switch2022 }));
}
