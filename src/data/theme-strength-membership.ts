import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms, ROOT } from "../config";
import { GLOBAL_X_OFF, type HoldingSource, type IssuerUniverse, type PublicThemeMember, type ThemeETFConfig } from "./etf-holdings";
import { readWatchlist, type OwnerWatchlist } from "./watchlist";

export type ThemeMember = {
  id: string; symbol: string | null; label: string; reason?: string; sourceUrl?: string;
  identity?: OwnerWatchlist["entries"][number];
};
export type ThemeMembership = {
  key: string; label: string; membershipType: "issuer" | "fixed" | "desk-curated" | "favorites";
  members: ThemeMember[]; scopeNote: string | null;
  sources: Omit<HoldingSource, "symbols" | "rawFile" | "fundName">[];
  unavailableReason: string | null; warnings: string[];
};
export const themeETFConfig = () => JSON.parse(readFileSync(join(ROOT, "config", "theme-etfs.json"), "utf8")) as ThemeETFConfig;
const symbol = (s: unknown): s is string => typeof s === "string" && /^[A-Z]{1,5}(?:[.\-][A-Z])?$/.test(s);
const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
/** Generated rows can predate the issuer field. Check the mapped fund, proxy
 * and source too. User-supplied universe overrides are handled separately. */
export function globalXMembership(mapping: ThemeETFConfig, key: string, sources: { etf: string; issuer?: string }[], proxy?: string) {
  const gx = (etf: string | undefined) => typeof etf === "string" && mapping.funds[etf.toUpperCase()]?.issuer === "globalx";
  return gx(proxy) || !!mapping.themes[key]?.funds?.some(gx)
    || sources.some(s => s?.issuer === "globalx" || gx(s?.etf));
}

const publicMember = (m: PublicThemeMember): ThemeMember => ({ id: m.symbol, symbol: m.symbol, label: m.name, reason: m.reason, sourceUrl: m.sourceUrl });

/** Deliberately does not call loadThemes(): a private universe override must never
 * replace these public baskets. Favorites has its own existing guarded reader. */
export function loadThemeStrengthMemberships(args: { dataDir?: string; mapping?: ThemeETFConfig; readFavorites?: () => OwnerWatchlist | undefined } = {}) {
  const dataDir = args.dataDir ?? config().dataDir, mapping = args.mapping ?? themeETFConfig();
  const file = join(dataDir, "sources", "issuer-universes.json");
  let generated: IssuerUniverse | undefined, publicError = "Public issuer memberships have not been built.";
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (!raw || !raw.universes || !raw.universeMeta || typeof raw.builtAt !== "string") throw new Error();
      generated = raw;
    } catch { publicError = "Saved public issuer memberships are invalid; refresh them explicitly."; }
  }
  const baskets: ThemeMembership[] = Object.entries(mapping.themes).map(([key, t]) => {
    const base: ThemeMembership = { key, label: t.label, membershipType: t.runtime === "favorites" ? "favorites" : t.membershipType ?? "issuer",
      members: [], scopeNote: t.scopeNote ?? null, sources: [], unavailableReason: null, warnings: [] };
    if (t.runtime === "favorites") {
      try {
        const list = (args.readFavorites ?? readWatchlist)();
        if (!list) base.unavailableReason = "Private Favorites file is missing.";
        else base.members = list.entries.map(e => ({ id: e.id, symbol: e.status === "supported" ? e.symbol! : null, label: e.label, reason: e.reason, identity: e }));
      } catch { base.unavailableReason = "Private Favorites file is malformed; repair it before using this basket."; }
      return base;
    }
    if (t.members) {
      if (!t.members.length || t.members.some(m => !symbol(m.symbol) || !m.name || !m.reason || !/^https:\/\//.test(m.sourceUrl)) || new Set(t.members.map(m => m.symbol)).size !== t.members.length)
        base.unavailableReason = "Approved public list is invalid.";
      else base.members = t.members.map(publicMember);
      return base;
    }
    if (!generated) { base.unavailableReason = publicError; return base; }
    const members = generated.universes[key], meta = generated.universeMeta[key];
    if (!Array.isArray(members) || !members.length || members.some(s => !symbol(s)) || new Set(members).size !== members.length || !Array.isArray(meta?.sources)
      || meta.sources.length !== t.funds.length || meta.sources.some(s => !s || !date(s.asOf) || !/^https:\/\//.test(s.sourceUrl) || !s.excluded || typeof s.excluded !== "object" || Object.values(s.excluded).some(n => !Number.isSafeInteger(n) || n < 0))
      || t.funds.some(etf => !meta.sources.some(s => s && s.etf === etf && date(s.asOf) && /^https:\/\//.test(s.sourceUrl)))) {
      base.unavailableReason = generated.unsupportedThemes?.[key] ?? "Complete public fund membership or dated source is unavailable.";
      return base;
    }
    if (globalXMembership(mapping, key, meta.sources, meta.etfProxy) && !ownTerms("global-x")) {
      base.unavailableReason = GLOBAL_X_OFF;
      return base;
    }
    base.members = [...members].sort().map(s => ({ id: s, symbol: s, label: s }));
    base.sources = meta.sources;
    // Configuration owns approved honest labels; the generated file owns dates,
    // source URLs, exclusions and member identity, never a private override.
    for (const etf of t.funds) if (generated.refreshErrors?.[etf]) base.warnings.push(`${etf} refresh failed; retained dated membership: ${generated.refreshErrors[etf]}`);
    return base;
  });
  return { builtAt: generated?.builtAt ?? null, membershipMethod: "Public issuer baskets plus approved fixed and desk-curated lists; private Favorites only at runtime.", baskets };
}
