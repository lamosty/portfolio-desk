import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const mode = process.argv[2]!, root = mkdtempSync(join(tmpdir(), "desk-chart-png-test-"));
process.env.DESK_DATA_DIR = join(root, "desk"); process.env.OML_DIR = join(root, "legacy");
process.env.DESK_CHROME = join(root, "fake-chrome");
globalThis.fetch = (() => { throw new Error("Chart must not fetch."); }) as unknown as typeof fetch;
mkdirSync(join(root, "desk/market-history"), { recursive: true });
writeFileSync(join(root, "desk/desk.config.json"), JSON.stringify({ dailyPage: { instruments: { AAA: { name: "Fictional & Company", kind: "company", currency: "USD" } } } }));
writeFileSync(join(root, "desk/market-history/aaa.json"), JSON.stringify({ series: { TRADES: [
  { date: "2025-01-02", open: 10, high: 12, low: 9, close: 11, volume: 100 },
  { date: "2025-01-03", open: 11, high: 13, low: 10, close: 12, volume: 200 },
] } }));
const capture = join(root, "capture.json");
const fake = `#!${process.execPath}
import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const args = process.argv.slice(2);
const url = args.find(a => a.startsWith("file://"));
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, html: readFileSync(fileURLToPath(url), "utf8"), scratch: fileURLToPath(url).replace(/\\/chart.html$/, "") }));
${mode === "timeout" ? "setInterval(() => {}, 1000);" : mode === "fail" || mode === "chart-fail" ? "process.exit(7);" : mode === "invalid" ? 'writeFileSync(args.find(a => a.startsWith("--screenshot=")).slice(13), "not a png");' : `writeFileSync(args.find(a => a.startsWith("--screenshot=")).slice(13), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=", "base64"));`}
`;
writeFileSync(process.env.DESK_CHROME, fake); chmodSync(process.env.DESK_CHROME, 0o700);
try {
  const { writeChartPng } = await import("../../src/chart-png");
  const { readChart } = await import("../../src/data/chart");
  if (mode === "missing-browser") process.env.DESK_CHROME = join(root, "does-not-exist");
  let result: unknown, error: string | undefined;
  try {
    result = mode.startsWith("chart") ? await readChart({ symbol: "AAA", image: "weekly" }) : await writeChartPng({ symbol: mode === "missing-bars" ? "NONE" : " aaa ", image: mode === "monthly" ? "monthly" : "weekly", ...(mode === "out" ? { out: join(root, "export/custom.png") } : {}) });
  } catch (e) { error = (e as Error).message; }
  const captured = existsSync(capture) ? JSON.parse(readFileSync(capture, "utf8")) : undefined;
  const path = (result as any)?.path ?? (result as any)?.image?.path;
  console.log(JSON.stringify({ result, error, captured, cleaned: captured ? !existsSync(captured.scratch) : true,
    ...(path ? { mode: statSync(path).mode & 0o777, dirMode: statSync(join(path, "..")).mode & 0o777, png: readFileSync(path).subarray(0, 8).toString("hex") } : {}) }));
} finally { rmSync(root, { recursive: true, force: true }); }
