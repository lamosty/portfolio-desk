import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { loadLevelsForRead } from "./store-readers";
import { findRange } from "./calc/chart-range";
import { floorMap } from "./calc/floor-map";
import { renderChartSvg } from "./chart-svg";
import { config } from "./config";
import { historyBars } from "./data/bars";
import { chartHistory } from "./data/long-bars";
import { readFloorRecord } from "./data/floor-study";

export async function writeChartPng(args: { symbol: string; image?: "weekly" | "monthly"; out?: string }) {
  const symbol = args.symbol.trim().toUpperCase(), timeframe = args.image ?? "weekly";
  if (!/^[A-Z0-9][A-Z0-9 .^/\-]{0,31}$/.test(symbol)) throw new Error("Invalid chart symbol.");
  const bars = historyBars(symbol), asOf = new Date().toISOString().slice(0, 10);
  const history = chartHistory(symbol, bars, asOf), candles = history[timeframe];
  const last = candles.at(-1);
  if (!last) throw new Error("No complete saved daily bars to draw.");
  const range = findRange(candles, { minLength: timeframe === "monthly" ? 12 : 52 });
  const book = loadLevelsForRead(), cfg = config();
  const splice = timeframe === "monthly" ? history.monthlySplice : history.weeklySplice;
  const svg = renderChartSvg({ symbol, name: cfg.dailyPage?.instruments?.[symbol]?.name, timeframe, candles, range, levels: book.levels, floorMap: floorMap(candles, timeframe, { dailyClose: bars.at(-1), weeklyCandles: history.weekly }), floorRecord: readFloorRecord(), extended: !!splice && !splice.reason });
  const directory = join(cfg.dataDir, "charts");
  const file = args.out ? resolve(args.out) : join(directory, `${symbol.replace(/[^A-Z0-9.-]/g, "-")}-${timeframe}-${last.date}.png`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!args.out) chmodSync(directory, 0o700);
  const scratch = mkdtempSync(join(tmpdir(), "desk-chart-png-"));
  chmodSync(scratch, 0o700);
  try {
    const html = join(scratch, "chart.html"), png = join(scratch, "out.png");
    writeFileSync(html, `<!doctype html><html><meta charset="utf-8"><style>html,body{margin:0;width:1200px;height:675px;overflow:hidden;background:#101923}svg{display:block}</style><body>${svg}</body></html>`, { mode: 0o600 });
    await new Promise<void>((done, reject) => {
      const child = spawn(process.env.DESK_CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${join(scratch, "profile")}`, "--window-size=1200,675", `--screenshot=${png}`, pathToFileURL(html).href], { stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
      child.once("error", () => reject(new Error("Chart browser could not start; check DESK_CHROME.")));
      child.once("close", (code, signal) => code === 0 ? done() : reject(new Error(signal === "SIGKILL" ? "Chart browser timed out after 60 seconds." : "Chart browser failed to render the PNG.")));
    });
    const signature = readFileSync(png).subarray(0, 8);
    if (!signature.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("Chart browser did not produce a PNG.");
    copyFileSync(png, file); chmodSync(file, 0o600);
    return { path: file, timeframe, from: candles[0]!.date, asOf: last.date, range: range ?? null, ...(history.notes.length ? { historyNotes: history.notes } : {}),
      rangeStatus: range?.break ? `broke ${range.break.direction === "up" ? "out" : "down"}` : range ? "still inside" : "no qualifying range",
      ...(book.errors.length ? { bookNote: "Some Book levels were unavailable; only valid saved levels are shown." } : {}) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
