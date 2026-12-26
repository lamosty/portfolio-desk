import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type WealthComparators = {
  currency: string;
  primary: { symbol: string; currency: string };
  nasdaq: { symbol: string; currency: string };
  secondary: { symbol: string; currency: string };
};

const ownTermsKeys = [
  "global-x",
  "project-eleven",
  "yahoo",
] as const;
export type OwnTermsKey = typeof ownTermsKeys[number];
export const ownTerms = (key: OwnTermsKey): boolean => config().ownTermsSources?.includes(key) ?? false;

export type DeskConfig = {
  // A lead hand-over edits only these private installation settings.
  lead: string;
  buildLead: string;
  // Optional conversation for information-only watch notices; unset sends them to the lead.
  watchTriage?: string;
  omlDir: string;
  dataDir: string;
  timeZone?: string;
  wealth?: { comparators?: WealthComparators };
  drivers?: { deal?: { from: string; baseline: string; through: string }; restart?: { baseline: string }; nonDollarTwins?: string[];
    instrumentFactors?: Record<string, { market: number; tilt: number; bitcoin: number }> };
  hyperliquid?: { proxies?: Record<string, string> };
  // openLine names when the owner trades a notice ("Sell at <openLine>"); youngLotLine replaces the
  // plain sentence for a sale with no lot past one year, for an installation that wants its own tax note.
  // sales and buybacks are the installation's own steps; the weekly rule doesn't run without sales.
  btcBandRule?: { startsOn?: string; openLine?: string; youngLotLine?: string;
    sales?: { percentile: number; fraction: number }[]; buybacks?: { percentile: number; fraction: number }[] };
  // An installation's own reminder appended to the phone alarm for old coins; absent means none.
  oldCoin?: { ruleLine?: string };
  keyNews?: {
    headlines?: { name: string; url: string; titlePrefix?: string };
    search?: { name: string; url: string; everyMinutes?: number };
  };
  // The credit-swap watch: the issuers read from DTCC's public credit file. `match` is a case-insensitive
  // pattern on the underlier name. The first name is the one the macro watch alerts on above `alertAboveBp`
  // (400 when absent); the others ride along as context. Absent or empty turns the watch off: no DTCC request.
  creditSwaps?: { label?: string; about?: string; alertAboveBp?: number; names?: { key: string; name: string; match: string }[] };
  // Sources the terms review in docs/news-sources.md could not clear. List only sources your own terms permit.
  // An absent or empty list enables none of these three.
  ownTermsSources?: string[];
  // Reviewed issuer investor-relations listings the results watch may read, by symbol (docs/news-sources.md
  // sets the review bar). Absent or empty means the watch reads SEC filings only.
  resultsIr?: Record<string, { url: string; format: "html" | "rss"; releasePath: string }>;
  // Credits one close-breadth run may spend; absent or 0 keeps the close collection off.
  breadth?: { closeCollect?: { maxCredits?: number } };
  charts?: { longHistory?: { maxCredits?: number } };
  // Peers named per holding replace the correlation pick; fund rows add to config/leveraged-funds.json.
  positioning?: { peers?: Record<string, string[]>; funds?: { fund: string; underlying: string; leverage: number }[] };
  tradesVsNothing?: { proxies?: (
    { symbol: string; currency: string; kind: "listing"; substitute: string; substituteCurrency: string; label: string }
    | { symbol: string; currency: string; kind: "bitcoin"; substitute: string; label: string }
  )[]; pencePrefixedGbp?: string[] };
  sec?: { contact?: string };
  archiveDir: string;
  universesFile: string;
  benchmark: string;
  ladder?: { hurdleSymbol?: string };
  wildBets: { monthlyUsd: number; ownerUsd: number; deskUsd: number; maxTicketUsd: number };
  // Installation-only adapter settings. The desk never opens keyFile itself.
  // aliases: older names this installation's board still uses in its variables, links, tools and records.
  coplora?: { url?: string; entry?: string; keyFile?: string; host?: string; folder?: string; aliases?: string[] };
  pasteSweep?: { maxModelCalls?: number; uploadsDir?: string };
  dailyPage?: { markets?: { symbol: string; name: string }[]; planId?: string;
    instruments?: Record<string, { name: string; kind: "company" | "fund" | "crypto" | "other"; currency: string; venue?: string }> };
  sitePrices?: { ibkr?: { host?: string; port?: number; clientId?: number } };
  priceWatch?: { enabled?: true; cadence?: { timeZone: "America/New_York"; weekdays: number[]; start: string; end: string; everyMinutes: number; verifiedAt: string; closeOffsetsMinutes?: number[] } };
  // billingCycleDay: the day of the month (1 to 28) the X API billing cycle starts; absent means the 1st.
  xFeed?: { enabled: boolean; billingCycleDay?: number; handles?: string[]; replyHandles?: string[]; listId?: string; monthlyBudgetUsd?: number; cadenceMinutes?: number; permanentImageRetentionHandles?: string[] };
  orders?: { enabled?: boolean; allowedMode?: "paper"; maxOrderPctPortfolio?: number; maxTransmittedPerDay?: number; maxSpreadPct?: number;
    connection?: { host?: string; port?: number; clientId?: number; account: string } };
  riskFreeRate: number;
  // `enabled` absent means on; only an explicit false turns the broker off.
  ibkr: { enabled?: boolean; clientId: number; timeoutMs: number; account?: string };
  marketdata: { mode: "cached" | "delayed" | "live"; maxQuoteSymbols: number; dailyBudget: number; reserveFloor: number };
  budgets: Record<string, number | string>;
};

export const ROOT = join(import.meta.dir, "..");

/** What the board is called: Coplora, then the names in `coplora.aliases`. */
export const boardNames = () => ["coplora", ...(config().coplora?.aliases ?? []).map(name => name.toLowerCase())];
/** A variable the board sets for the programs it starts, such as COPLORA_ENGINE. */
export const boardVariable = (name: string) => boardNames().map(board => process.env[`${board.toUpperCase()}_${name}`]).find(value => value);

const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

let cached: DeskConfig | undefined;
let cachedSelection: string | undefined;
let defaultDailyBudget: unknown;
let defaultDataDir: string | undefined;

export function config(expectedDataDir?: string): DeskConfig {
  if (cached) {
    const selected = expectedDataDir ?? process.env.DESK_DATA_DIR ?? defaultDataDir;
    if (expectedDataDir !== undefined && resolve(expand(expectedDataDir)) !== cached.dataDir)
      throw new Error("Selected data folder differs from the cached desk config; use a fresh process.");
    if (expectedDataDir === undefined && selected && resolve(expand(selected)) !== cachedSelection) {
      cached = undefined;
    } else {
      return cached;
    }
  }
  const defaults = { lead: "", buildLead: "", ...JSON.parse(readFileSync(join(ROOT, "desk.config.json"), "utf8")) } as DeskConfig;
  defaultDataDir = defaults.dataDir || join(homedir(), ".oml-desk");
  defaultDailyBudget = defaults.marketdata.dailyBudget;
  // Locate private settings in the existing data directory. DESK_DATA_DIR also keeps copied-data
  // runs isolated even when a private file contains paths for a different installation.
  const dataDir = resolve(expand(expectedDataDir ?? process.env.DESK_DATA_DIR ?? (defaults.dataDir || join(homedir(), ".oml-desk"))));
  const file = join(dataDir, "desk.config.json");
  const local = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Partial<DeskConfig> : {};
  const raw: DeskConfig = {
    ...defaults, ...local,
    ibkr: { ...defaults.ibkr, ...local.ibkr },
    marketdata: { ...defaults.marketdata, ...local.marketdata },
    budgets: { ...defaults.budgets, ...local.budgets },
    wildBets: { ...defaults.wildBets, ...local.wildBets },
    wealth: { ...defaults.wealth, ...local.wealth },
    drivers: { ...defaults.drivers, ...local.drivers },
    hyperliquid: { ...defaults.hyperliquid, ...local.hyperliquid },
  };
  const cfg: DeskConfig = {
    ...raw,
    omlDir: resolve(dataDir, expand(process.env.OML_DIR ?? raw.omlDir)),
    dataDir,
    universesFile: resolve(dataDir, expand(raw.universesFile)),
    archiveDir: resolve(dataDir, expand(raw.archiveDir || join(homedir(), ".local", "share", "oml-desk-proof", "archive"))),
    // A second client (e.g. Codex next to Claude) needs its own IBKR client id: TWS refuses duplicates.
    ibkr: { ...raw.ibkr, ...(process.env.DESK_IBKR_CLIENT_ID ? { clientId: Number(process.env.DESK_IBKR_CLIENT_ID) } : {}) },
  };
  if (cfg.wealth?.comparators) for (const key of ["primary", "nasdaq", "secondary"] as const)
    cfg.wealth.comparators[key].symbol = cfg.wealth.comparators[key].symbol.toUpperCase();
  if (cfg.drivers?.nonDollarTwins)
    cfg.drivers.nonDollarTwins = cfg.drivers.nonDollarTwins.map(symbol => symbol.toUpperCase());
  if (cfg.drivers?.instrumentFactors)
    cfg.drivers.instrumentFactors = Object.fromEntries(Object.entries(cfg.drivers.instrumentFactors).map(([symbol, factors]) => [symbol.toUpperCase(), factors]));
  if (cfg.hyperliquid?.proxies)
    cfg.hyperliquid.proxies = Object.fromEntries(Object.entries(cfg.hyperliquid.proxies).map(([symbol, perp]) => [symbol.toUpperCase(), perp]));
  // Optional page groups are validated by the page; a bad group must not disable account tools.
  // Only the type is checked here. The link itself is checked where a lead is used
  // (scripts/lead.ts and each send), so a typo in a hand-over cannot stop every desk process.
  for (const key of ["lead", "buildLead"] as const) {
    if (typeof cfg[key] !== "string") throw new Error(`Invalid desk.config.json ${key}: expected a Coplora conversation link or an empty string.`);
  }
  if (cfg.keyNews !== undefined) {
    const feeds = cfg.keyNews;
    if (!feeds || typeof feeds !== "object" || Array.isArray(feeds)) throw new Error("Invalid desk.config.json keyNews.");
    for (const feed of [feeds.headlines, feeds.search]) {
      if (feed === undefined) continue;
      const url = typeof feed?.url === "string" && URL.canParse(feed.url) ? new URL(feed.url) : null;
      const name = typeof feed?.name === "string" ? feed.name.trim() : "";
      if (!url || url.protocol !== "https:" || url.username || url.password || !name || name.length > 60 || /[\r\n]/.test(name))
        throw new Error("Invalid desk.config.json keyNews feed. Use a short name and an HTTPS URL without credentials.");
      feed.name = name;
    }
    // The prefix is matched as written (its trailing space matters), so it is checked but not trimmed.
    const prefix = feeds.headlines?.titlePrefix, minutes = feeds.search?.everyMinutes;
    if (prefix !== undefined && (typeof prefix !== "string" || !prefix.trim() || prefix.length > 60 || /[\r\n]/.test(prefix)))
      throw new Error("Invalid desk.config.json keyNews.headlines.titlePrefix.");
    if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1)) throw new Error("Invalid desk.config.json keyNews.search.everyMinutes.");
  }
  if (cfg.ownTermsSources !== undefined && (!Array.isArray(cfg.ownTermsSources)
    || cfg.ownTermsSources.some(key => !ownTermsKeys.includes(key as OwnTermsKey))))
    throw new Error(`Invalid desk.config.json ownTermsSources: expected a list containing only ${ownTermsKeys.join(", ")}.`);
  for (const sub of ["notes", "cache/bars", "cache/earnings", "cache/md", "logs"]) {
    mkdirSync(join(cfg.dataDir, sub), { recursive: true });
  }
  cached = cfg;
  cachedSelection = dataDir;
  return cfg;
}

/** The data folder config() has cached, or undefined before its first call. Reads nothing. */
export const loadedDataDir = (): string | undefined => cached?.dataDir;

export const deskTimeZone = (dataDir?: string): string => {
  if (!dataDir) return config().timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Rebuilds read only their selected root; they must never load or create ambient config folders.
  const defaults = JSON.parse(readFileSync(join(ROOT, "desk.config.json"), "utf8"));
  let local: { timeZone?: string } = {};
  try { local = JSON.parse(readFileSync(join(dataDir, "desk.config.json"), "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  return local.timeZone ?? defaults.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
};
/** The desk zone's short name at that instant, or its offset from GMT where the zone has no abbreviation. */
export const deskZoneName = (at: number | Date = Date.now()): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), timeZoneName: "short" }).formatToParts(at).find(p => p.type === "timeZoneName")!.value;

/** Refresh only the cap; paths, credentials and other settings keep their existing lifetime. */
export function currentMarketDataDailyBudget(): number {
  try {
    const cfg = config();
    let local: unknown;
    try { local = JSON.parse(readFileSync(join(cfg.dataDir, "desk.config.json"), "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; local = {}; }
    if (!local || typeof local !== "object" || Array.isArray(local)) throw new Error();
    const md = (local as { marketdata?: unknown }).marketdata;
    if (md !== undefined && (!md || typeof md !== "object" || Array.isArray(md))) throw new Error();
    // Absence retains the existing public default (zero allowance in this repo).
    // Invalid/unreadable settings never keep an older, potentially higher cap.
    const override = (md as { dailyBudget?: unknown } | undefined)?.dailyBudget;
    const cap = md && Object.hasOwn(md, "dailyBudget") ? override : defaultDailyBudget;
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) throw new Error();
    return cap;
  } catch {
    // Never include parser input or raw configuration values in a public tool error.
    throw new Error("MarketData daily cap unavailable: desk.config.json must be readable JSON with a non-negative safe-integer marketdata.dailyBudget. Budgeted reads are blocked.");
  }
}

const fileEnvs = new Map<string, Record<string, string>>();

// Shared with HTTP redaction so every supported private env source is scrubbed there too.
export function privateEnvFiles(): string[] {
  const cfg = config();
  return [process.env.DESK_ENV_FILE ? resolve(expand(process.env.DESK_ENV_FILE)) : join(cfg.dataDir, ".env"), join(cfg.omlDir, ".env")];
}

// Process environment, then the private desk env file, then legacy OML. Never log values.
export function secret(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  for (const file of privateEnvFiles()) {
    let values = fileEnvs.get(file);
    if (!values) {
      values = {};
      if (existsSync(file)) {
        for (const line of readFileSync(file, "utf8").split("\n")) {
          const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
          if (!m?.[1]) continue;
          const raw = m[2] ?? "";
          const value = raw.match(/^(["'])(.*?)\1\s*(?:#.*)?$/)?.[2] ?? raw.replace(/\s+#.*$/, "").trim();
          if (value) values[m[1]] = value;
        }
      }
      fileEnvs.set(file, values);
    }
    if (values[name]) return values[name];
  }
  return undefined;
}
