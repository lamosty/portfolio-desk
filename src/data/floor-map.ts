import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { compactFloorMap, floorMap } from "../calc/floor-map";
import { candlePeriod } from "../calc/chart-range";
import { CHART_NOTE } from "../chart-svg";
import { chartHistory } from "./long-bars";
import { historyBars } from "./bars";
import { readFloorRecord } from "./floor-study";
import { sessionClock, settledUSSessionDate, US_SESSION_HOLIDAYS } from "./volume";

const zoneSchema = z.object({ price: z.number().positive(), role: z.enum(["floor", "ceiling"]), touches: z.number().int().min(2), firstTouch: z.iso.date(), lastTouch: z.iso.date(), distancePct: z.number(), dailyDistancePct: z.number().nullable(), dailySide: z.enum(["below", "above"]).optional(), brokenAt: z.iso.date().optional(), label: z.enum(["old floor, now overhead", "old ceiling, now floor"]).optional() });
const zone = zoneSchema.nullable();
const rowSchema = z.object({ symbol: z.string(), asOfWeek: z.iso.date().nullable(), historyStart: z.iso.date().nullable(), close: z.number().positive().nullable(),
  dailyClose: z.object({ date: z.iso.date(), close: z.number().positive() }).nullable(),
  floor: zone, nextFloor: zone, ceiling: zone, rangeZones: z.array(zoneSchema), trend: z.object({ direction: z.string() }).passthrough(), averages: z.array(z.object({ periods: z.number(), value: z.number().nullable(), distancePct: z.number().nullable(), dailyDistancePct: z.number().nullable(), direction: z.string().nullable(), reason: z.string().optional() })), range: z.unknown(),
}).passthrough();
const batchSchema = z.object({ generatedAt: z.iso.datetime(), asOfWeek: z.iso.date(), rows: z.array(rowSchema), note: z.string().optional() });
const file = () => join(config().dataDir, "floor-map.json");
export function lastCompletedWeek(now = new Date().toISOString()) {
  const clock = sessionClock(now), settled = settledUSSessionDate(now), d = new Date(`${clock.date}T00:00:00Z`), weekday = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (weekday + 6) % 7 + 4);
  const finalSession = new Date(d);
  while (US_SESSION_HOLIDAYS.has(finalSession.toISOString().slice(0, 10))) finalSession.setUTCDate(finalSession.getUTCDate() - 1);
  if (settled < finalSession.toISOString().slice(0, 10)) d.setUTCDate(d.getUTCDate() - 7);
  return d.toISOString().slice(0, 10);
}
export function markFloorRows(rows: z.infer<typeof rowSchema>[], symbols?: string[], now = new Date().toISOString()) {
  const wanted = symbols && new Set(symbols.map(s => s.trim().toUpperCase())), expected = candlePeriod(lastCompletedWeek(now), false);
  return rows.filter(r => !wanted || wanted.has(r.symbol)).map(row => ({ ...row,
    stale: !row.asOfWeek || candlePeriod(row.asOfWeek, false) < expected }))
    .sort((a, b) => Math.abs(a.floor?.distancePct ?? Infinity) - Math.abs(b.floor?.distancePct ?? Infinity) || a.symbol.localeCompare(b.symbol));
}
export function readFloorMap(args: { symbols?: string[] } = {}) {
  if (!existsSync(file())) return { rows: [], unavailable: "No saved floor map; run scripts/floor-map.ts.", creditsUsed: 0, note: CHART_NOTE };
  try {
    const saved = batchSchema.parse(JSON.parse(readFileSync(file(), "utf8")));
    const floorRecord = readFloorRecord();
    return { generatedAt: saved.generatedAt, asOfWeek: saved.asOfWeek, rows: markFloorRows(saved.rows, args.symbols), ...(saved.note ? { coverageNote: saved.note } : {}), ...(floorRecord ? { floorRecord } : {}), creditsUsed: 0, note: CHART_NOTE };
  } catch { return { rows: [], unavailable: "Saved floor map is invalid; regenerate it.", creditsUsed: 0, note: CHART_NOTE }; }
}
export function writeFloorMap(symbols: string[], note?: string) {
  const rows = [...new Set(symbols)].map(symbol => {
    const bars = historyBars(symbol), history = chartHistory(symbol, bars);
    return { symbol, ...compactFloorMap(floorMap(history.weekly, "weekly", { dailyClose: bars.at(-1) })), ...(history.notes.length ? { historyNotes: history.notes } : {}) };
  });
  const batch = { generatedAt: new Date().toISOString(), asOfWeek: lastCompletedWeek(), rows, ...(note ? { note } : {}) };
  const directory = config().dataDir; mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = file(), temp = `${target}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(batch), { mode: 0o600, flag: "wx" }); renameSync(temp, target); chmodSync(target, 0o600);
  return batch;
}
