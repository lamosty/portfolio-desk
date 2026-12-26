import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { ownedText, safeRoot } from "../idea-journal";
import { saveLevelJson } from "../level-watch";

const schema = z.object({
  version: z.literal(1), evaluatedAt: z.iso.datetime(), asOf: z.iso.date(),
  scope: z.object({ universe: z.enum(["themes", "all", "explicit"]), symbols: z.array(z.string()),
    minMarketCap: z.number(), minBelowHighPct: z.number(), nearSma200Pct: z.number() }),
  rows: z.array(z.object({ symbol: z.string(), company: z.string(), close: z.number().positive(),
    distanceHighPct: z.number(), revenueGrowthPct: z.number() })),
  coverage: z.object({ requestedUniqueMembers: z.number(), priceCovered: z.number(), accountingCached: z.number(), eligibilityUnknown: z.number() }),
  change: z.object({ previousAt: z.iso.datetime(), added: z.array(z.string()), removed: z.array(z.string()) }).nullable(),
});
export type WashoutSnapshot = z.infer<typeof schema>;

function snapshotRoot(dataDir: string) {
  const baseline = join(dataDir, "baseline.json");
  if (!existsSync(baseline)) return dataDir;
  const live = JSON.parse(ownedText(baseline)).liveDataDir;
  if (typeof live !== "string" || !live.trim()) throw new Error("Washout snapshot needs the job's live data directory.");
  // Like the shared price/account caches, this is a research observation, not a
  // published analyst decision. A job draft is removed at publication, so keeping
  // its screen only there would silently discard the site's latest list.
  return safeRoot(live);
}

export function readWashoutSnapshot(dataDir = config().dataDir): WashoutSnapshot | undefined {
  const path = join(snapshotRoot(dataDir), "quality-washout.json");
  if (!existsSync(path)) return;
  // Corruption is distinct from never having run: the site can show a warning.
  return schema.parse(JSON.parse(ownedText(path)));
}

export function saveWashoutSnapshot(input: Omit<WashoutSnapshot, "version" | "change">, dataDir = config().dataDir) {
  input = schema.omit({ version: true, change: true }).parse(input);
  dataDir = snapshotRoot(dataDir);
  const previous = readWashoutSnapshot(dataDir);
  if (previous && Date.parse(previous.evaluatedAt) > Date.parse(input.evaluatedAt)) return previous;
  const comparable = previous && JSON.stringify(previous.scope) === JSON.stringify(input.scope);
  const before = new Set(previous?.rows.map(r => r.symbol)), after = new Set(input.rows.map(r => r.symbol));
  const snapshot = schema.parse({ version: 1, ...input, change: comparable ? { previousAt: previous.evaluatedAt,
    added: [...after].filter(s => !before.has(s)).sort(), removed: [...before].filter(s => !after.has(s)).sort() } : null });
  saveLevelJson(dataDir, "quality-washout.json", snapshot);
  return snapshot;
}
