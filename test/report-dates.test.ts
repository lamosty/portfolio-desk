import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const at = Date.parse("2026-04-10T12:00:00Z"), old = "2026-03-01T12:00:00.000Z";
const symbols = ["FICT", "FICT.B", "FICY", "FIETF"];
const recent = { filings: { recent: { form: ["8-K"], items: ["2.02"], acceptanceDateTime: ["2026-04-01T20:01:00Z"], accessionNumber: ["fictional"] }, files: [] } };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "report-dates-test-"));
  const put = (file: string, value: unknown) => { mkdirSync(join(dir, file, ".."), { recursive: true }); writeFileSync(join(dir, file), JSON.stringify(value)); };
  put("desk.config.json", { universesFile: "universes.json" });
  put("universes.json", { universes: { fictional: symbols } });
  put("http/sec.gov.json", { next: 0 });
  put("report-dates/sec/company_tickers.json", { at, body: { a: { ticker: "FICT", cik_str: 111 }, b: { ticker: "FICT-B", cik_str: 111 }, c: { ticker: "FICY", cik_str: 222 } } });
  for (const symbol of symbols.slice(0, 3)) put(`report-dates/${symbol}.json`, { symbol, cik: symbol === "FICY" ? "0000000222" : "0000000111", since: "2026-01-01", collectedAt: old, sources: [], reports: [], warnings: [] });
  const env = { ...process.env, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env"), OML_DIR: join(dir, "absent"), DESK_HTTP_STATE_DIR: join(dir, "http") };
  const run = (mode = "success") => {
    const code = `
      import { spyOn } from "bun:test";
      import { writeFileSync, readFileSync } from "node:fs";
      const calls = [], mode = ${JSON.stringify(mode)}, recent = ${JSON.stringify(recent)};
      globalThis.fetch = async () => { throw new Error("Synthetic network forbidden"); };
      spyOn(Bun, "spawn").mockImplementation((cmd) => {
        if (cmd[0] !== "bun" || !cmd[1].endsWith("/scripts/sec-get.ts")) throw new Error("SEC helper required");
        calls.push(cmd[2]);
        const missing = mode === "refusal" || mode === "404" && cmd[2].includes("0000000111");
        const status = mode === "refusal" ? 403 : missing ? 404 : 200;
        if (!missing) writeFileSync(cmd[3], JSON.stringify(mode === "invalid" && cmd[2].includes("0000000111") ? { bad: true } : recent));
        return { exited: Promise.resolve(status === 404 ? 1 : 0), stdout: new Blob(["Status: " + status + "; bytes: 0\\n"]).stream() };
      });
      const { collectReportDates } = await import("./scripts/collect-report-dates");
      const result = await collectReportDates({ symbols: ${JSON.stringify(symbols)}, since: "2026-01-01", now: ${at} });
      const stores = Object.fromEntries(${JSON.stringify(symbols.slice(0, 3))}.map(s => [s, JSON.parse(readFileSync(process.env.DESK_DATA_DIR + "/report-dates/" + s + ".json", "utf8"))]));
      console.log(JSON.stringify({ result, calls, stores }));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", code], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString());
  };
  return { dir, put, run, env };
}

test("full mapped list refreshes through sec-get once per issuer; unmapped routes are separate", () => {
  const f = fixture(), { result, calls, stores } = f.run();
  expect(result).toMatchObject({ symbols: 4, issuers: 2, saved: 3, unmapped: 1, failed: 0, fetched: 2, complete: true, networkStopped: false });
  expect(calls).toEqual(["https://data.sec.gov/submissions/CIK0000000111.json", "https://data.sec.gov/submissions/CIK0000000222.json"]);
  expect(stores.FICT.reports).toHaveLength(1);
  expect(stores["FICT.B"].reports).toEqual(stores.FICT.reports);
});

test("a shared refusal pause is untouched and stale caches cannot advance saved collection dates", () => {
  const f = fixture();
  f.put("http/sec.gov.json", { next: 0, until: Date.now() + 3600_000, status: 403, reason: "Synthetic refusal" });
  f.put("report-dates/sec/CIK0000000111.json", { at: Date.parse(old), body: recent });
  const before = readFileSync(join(f.dir, "http/sec.gov.json"), "utf8");
  const { result, calls, stores } = f.run();
  expect(result).toMatchObject({ saved: 0, failed: 3, unmapped: 1, complete: false, networkStopped: true });
  expect(calls).toEqual([]);
  expect(Object.values(stores).every((s: any) => s.collectedAt === old)).toBe(true);
  expect(readFileSync(join(f.dir, "http/sec.gov.json"), "utf8")).toBe(before);
});

test("zero exit without an output page stops helper launches and reports the refusal", () => {
  const { result, calls, stores } = fixture().run("refusal");
  expect(calls).toHaveLength(1);
  expect(result).toMatchObject({ saved: 0, failed: 3, complete: false, networkStopped: true });
  expect(result.stopReason).toContain("403");
  expect(stores.FICT.collectedAt).toBe(old);
});

test("one unavailable issuer does not stop the rest of the mapped list", () => {
  const { result, calls } = fixture().run("404");
  expect(calls).toHaveLength(2);
  expect(result).toMatchObject({ saved: 1, failed: 2, unmapped: 1, complete: false, networkStopped: false });
});

test("invalid cached pages are refreshed and invalid responses never replace saved reports", () => {
  const f = fixture();
  f.put("report-dates/sec/CIK0000000111.json", { at, body: { bad: true } });
  expect(f.run().result).toMatchObject({ fetched: 2, saved: 3, failed: 0 });
  const invalid = fixture().run("invalid");
  expect(invalid.result).toMatchObject({ saved: 1, failed: 2, complete: false });
  expect(invalid.stores.FICT.collectedAt).toBe(old);
});

test("fresh cache reuse retains its observation time instead of the collection attempt time", () => {
  const f = fixture(), cachedAt = at - 3600_000;
  for (const cik of ["0000000111", "0000000222"]) f.put(`report-dates/sec/CIK${cik}.json`, { at: cachedAt, body: recent });
  const { result, calls, stores } = f.run();
  expect(result).toMatchObject({ saved: 3, fetched: 0, complete: true });
  expect(calls).toEqual([]);
  expect(stores.FICT.collectedAt).toBe(new Date(cachedAt).toISOString());
});

test("the scheduled CLI exits nonzero for missing mapped coverage", () => {
  const f = fixture();
  const child = Bun.spawnSync([process.execPath, "scripts/collect-report-dates.ts", "--offline", "--since", "2026-01-01"], { cwd: join(import.meta.dir, ".."), env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(1);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({ symbols: 4, saved: 0, unmapped: 1, failed: 3, complete: false });
});
