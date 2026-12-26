import { appendFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { candlePeriod } from "./calc/chart-range";
import type { Zone } from "./calc/floor-map";
import { lastCompletedWeek } from "./data/floor-map";
import { FLOOR_HEADER } from "./level-notify";
import { saveLevelJson } from "./level-watch";

export const FLOOR_NEAR_PCT = 3;
export const FLOOR_MIN_TOUCH_SPAN_WEEKS = 52;
export type FloorWatchRow = {
  symbol: string; asOfWeek: string | null; close: number | null; tolerancePct?: number;
  floor: Zone | null; nextFloor: Zone | null; rangeZones: Zone[]; range?: { bottom: number } | null;
  trend: { direction: string }; averages: { periods: number; value: number | null; distancePct: number | null }[];
};
export const floorEventSchema = z.object({ symbol: z.string().min(1), week: z.iso.date(), kind: z.enum(["near", "broke"]),
  zonePrice: z.number().positive(), touches: z.number().int().min(2), weeklyClose: z.number().positive(), isHolding: z.boolean() });
export type FloorEvent = z.infer<typeof floorEventSchema>;
export type FloorHit = FloorEvent & { name: string; firstTouch: string; lastTouch: string; distancePct: number;
  trend: string; averages: FloorWatchRow["averages"] };
export function qualifyingFloors(row: FloorWatchRow) {
  const zones: Zone[] = [];
  for (const z of [row.floor, ...row.rangeZones.filter(z => z.price === row.range?.bottom)]) {
    if (!z || z.role !== "floor" || z.touches < 2 || Date.parse(candlePeriod(z.lastTouch, false)) - Date.parse(candlePeriod(z.firstTouch, false)) < FLOOR_MIN_TOUCH_SPAN_WEEKS * 7 * 864e5
      || zones.some(p => Math.abs(z.price / p.price - 1) * 100 <= (row.tolerancePct ?? 3))) continue;
    zones.push(z);
  }
  return zones;
}
export function floorHits(row: FloorWatchRow, prior: FloorWatchRow | undefined, week: string, isHolding = false, name = row.symbol): FloorHit[] {
  if (!row.asOfWeek || !row.close || candlePeriod(row.asOfWeek, false) !== candlePeriod(week, false)) return [];
  const close = row.close, candidates: { kind: FloorEvent["kind"]; zone: Zone }[] = [];
  for (const zone of qualifyingFloors(row)) if (close >= zone.price && (close / zone.price - 1) * 100 <= FLOOR_NEAR_PCT + 1e-9) candidates.push({ kind: "near", zone });
  if (prior?.asOfWeek && prior.close && Date.parse(candlePeriod(row.asOfWeek, false)) - Date.parse(candlePeriod(prior.asOfWeek, false)) === 7 * 864e5) {
    for (const zone of qualifyingFloors(prior)) if (prior.close >= zone.price && close < zone.price) candidates.push({ kind: "broke", zone });
  }
  return candidates.map(({ kind, zone }) => ({ symbol: row.symbol, week, kind, zonePrice: zone.price, touches: zone.touches,
    weeklyClose: close, isHolding, name, firstTouch: zone.firstTouch, lastTouch: zone.lastTouch, distancePct: (close / zone.price - 1) * 100,
    trend: row.trend.direction, averages: row.averages }));
}
export const floorHitKey = (h: FloorEvent) => `${h.symbol}:${h.zonePrice}:${h.kind}:${candlePeriod(h.week, false)}`;
const signed = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const money = (n: number) => `$${n < 1 ? n.toLocaleString("en-US", { maximumSignificantDigits: 3 }) : n.toFixed(n >= 100 ? 0 : 1)}`;
export function floorWatchDetails(hits: FloorHit[]) {
  const line = (h: FloorHit) => {
    const averages = [50, 200].map(n => {
      const a = h.averages.find(a => a.periods === n);
      return `${n}w ${a?.value == null ? "unavailable" : `${money(a.value)} (${a.distancePct == null ? "n/a" : signed(a.distancePct)})`}`;
    }).join(", ");
    return `${h.name} (${h.symbol}) ${h.kind} ${money(h.zonePrice)}; ${h.touches} touches ${h.firstTouch}–${h.lastTouch}; ${signed(h.distancePct)}; trend ${h.trend}; ${averages}; ${h.isHolding ? "holding" : "Favorites"}`;
  };
  return hits.map(line).join("\n");
}
export function floorWatchText(hits: FloorHit[]) {
  const budget = 3500 - FLOOR_HEADER.length - 2;
  const header = "Multi-year floors. Holding names first, then distance to the floor. Full details attached.\n";
  const line = (h: FloorHit, withName: boolean) => `${withName ? `${h.name.slice(0, 22)} (` : ""}${h.symbol}${withName ? ")" : ""} ${h.kind} ${money(h.zonePrice)} ${signed(h.distancePct)} ${h.isHolding ? "holding" : "Favorites"}`;
  let text = header + hits.map(h => line(h, true)).join("\n");
  if (text.length > budget) text = header + hits.map(h => line(h, false)).join("\n");
  if (text.length > budget) text = "Floors: symbol near/broke price, close distance. Holdings first; full details attached.\n" + hits.map(h => `${h.symbol} ${h.kind} ${money(h.zonePrice)} ${signed(h.distancePct)}${h.isHolding ? " holding" : ""}`).join("\n");
  if (text.length > budget) throw new Error("Floor hits exceed the lead message limit; all hits retained in status.");
  return text;
}
type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
export type FloorWatchOptions = {
  root: string; now: string; signal: AbortSignal;
  prepare: () => Promise<{ rows: FloorWatchRow[]; prior: Map<string, FloorWatchRow>; holdings: Set<string>; names: Record<string, string>; creditsUsed: number }>;
  image: (symbol: string) => Promise<string>;
  send: (text: string, files: string[], signal: AbortSignal) => Promise<Delivery>;
  failure: (text: string, signal: AbortSignal) => Promise<Delivery>;
};
export async function runFloorWatch(o: FloorWatchOptions) {
  const week = lastCompletedWeek(o.now), status = { runAt: o.now, week, rowsEvaluated: 0, staleRows: [] as { symbol: string; asOfWeek: string | null }[], hits: [] as FloorHit[], creditsUsed: 0,
    delivery: "none" as string, errors: [] as string[] };
  try {
    const data = await o.prepare(); status.creditsUsed = data.creditsUsed;
    const stateFile = join(o.root, "floor-watch-state.json");
    const state = existsSync(stateFile) ? z.object({ version: z.literal(1), alerts: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync(stateFile, "utf8"))) : { version: 1 as const, alerts: {} as Record<string, string> };
    const observed: FloorHit[] = [];
    for (const row of data.rows) {
      if (!row.asOfWeek || candlePeriod(row.asOfWeek, false) !== candlePeriod(week, false)) { status.staleRows.push({ symbol: row.symbol, asOfWeek: row.asOfWeek }); continue; }
      status.rowsEvaluated++;
      const prior = data.prior.get(row.symbol), hits = floorHits(row, prior, week, data.holdings.has(row.symbol), data.names[row.symbol] ?? row.symbol);
      observed.push(...hits);
      status.hits.push(...hits.filter(h => {
        if (state.alerts[floorHitKey(h)]) return false;
        if (h.kind !== "near") return true;
        let alerted = false;
        for (const key of Object.keys(state.alerts)) {
          const [symbol, price, kind, at] = key.split(":");
          if (symbol !== h.symbol || kind !== "near" || !at || at > candlePeriod(week, false)
            || Math.abs(Number(price) / h.zonePrice - 1) * 100 > (row.tolerancePct ?? 3)) continue;
          if (at === candlePeriod(week, false)) return false;
          alerted = true;
        }
        return !alerted || !!(prior?.asOfWeek && prior.close
          && Date.parse(candlePeriod(week, false)) - Date.parse(candlePeriod(prior.asOfWeek, false)) === 7 * 864e5
          && (prior.close / h.zonePrice - 1) * 100 > FLOOR_NEAR_PCT + 1e-9);
      }));
    }
    if (observed.length) {
      const events = join(o.root, "floor-events.jsonl");
      const recorded = new Set(existsSync(events) ? readFileSync(events, "utf8").split("\n").filter(Boolean).map(line => floorHitKey(floorEventSchema.parse(JSON.parse(line)))) : []);
      const fresh = observed.filter(h => !recorded.has(floorHitKey(h)));
      if (fresh.length) {
        appendFileSync(events, fresh.map(h => JSON.stringify(floorEventSchema.parse(h))).join("\n") + "\n", { mode: 0o600 }); chmodSync(events, 0o600);
      }
    }
    status.hits.sort((a, b) => Number(b.isHolding) - Number(a.isHolding) || Math.abs(a.distancePct) - Math.abs(b.distancePct) || a.symbol.localeCompare(b.symbol));
    if (status.hits.length) {
      for (const h of status.hits) state.alerts[floorHitKey(h)] = "preparing";
      saveLevelJson(o.root, "floor-watch-state.json", state);
      const text = floorWatchText(status.hits), files: string[] = [];
      const details = join(o.root, `floor-watch-${week}.txt`);
      appendFileSync(details, floorWatchDetails(status.hits) + "\n", { mode: 0o600, flag: "w" }); chmodSync(details, 0o600); files.push(details);
      for (const symbol of [...new Set(status.hits.map(h => h.symbol))].slice(0, 5)) files.push(await o.image(symbol));
      for (const h of status.hits) state.alerts[floorHitKey(h)] = "sending";
      saveLevelJson(o.root, "floor-watch-state.json", state);
      status.delivery = "uncertain";
      status.delivery = await o.send(text, files, o.signal);
      for (const h of status.hits) state.alerts[floorHitKey(h)] = status.delivery;
      saveLevelJson(o.root, "floor-watch-state.json", state);
      if (status.delivery !== "accepted") throw new Error(`Floor watch delivery ${status.delivery}; retained dispatch will not be replayed.`);
    }
  } catch (e) {
    status.errors.push(e instanceof Error ? e.message : "Floor watch failed.");
    const result = await o.failure(`Floor watch failed: ${status.errors.join(" ")}`, o.signal).catch(() => "uncertain");
    status.delivery = status.delivery === "none" ? `job problem: ${result}` : status.delivery;
  }
  saveLevelJson(o.root, "floor-watch-status.json", status);
  return status;
}
