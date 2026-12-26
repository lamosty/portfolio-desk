import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleThemes, type HoldingSource, type ThemeETFConfig } from "../src/data/etf-holdings";
import { loadThemeStrengthMemberships, themeETFConfig } from "../src/data/theme-strength-membership";
import { watchlistSchema } from "../src/data/watchlist";

const mapping: ThemeETFConfig = { funds: { SYN: { issuer: "spdr", name: "Fixture", url: "https://example.test/syn.xlsx" } },
  themes: { test: { label: "Public fixture", funds: ["SYN"], scopeNote: "Honest broad proxy." },
    favorites: { label: "Favorites", funds: [], runtime: "favorites" },
    curated: { label: "Desk-curated fixture", funds: [], membershipType: "desk-curated", members: [{ symbol: "CCC", name: "Fixture C", reason: "Public fixture business.", sourceUrl: "https://example.test/products" }] } }, unsupportedThemes: {} };
const source: HoldingSource = { etf: "SYN", asOf: "2026-10-15", fundName: "Fixture", issuer: "spdr", sourceUrl: "https://example.test/syn.xlsx", retrievedAt: "2026-10-16T07:00:00Z", sha256: "synthetic", rawFile: "synthetic", symbols: ["AAA", "BBB"], excluded: { overseas: 3 } };
const favorites = () => watchlistSchema.parse({ version: 1, name: "Synthetic private list", source: { note: "fixture.md", asOf: "2026-10-15", sha256: "a".repeat(64), method: "saved_screenshot_transcription", omissions: ["Synthetic omission."] }, entries: [
  { id: "routed", label: "Private fixture A", sourceSymbol: "AAA", symbol: "AAA", kind: "stock", venue: "NASDAQ", currency: "USD", status: "supported", reason: "Explicit US identity." },
  { id: "unrouted", label: "Private fixture foreign", sourceSymbol: "FOREIGN", kind: "stock", venue: "XETRA", currency: "EUR", status: "unsupported_route", reason: "Foreign venue is unsupported." },
] });
const temporary = () => mkdtempSync(join(tmpdir(), "desk-theme-membership-"));

test("the strength loader always uses generated public membership despite a private universe override", () => {
  const dir = temporary();
  try {
    mkdirSync(join(dir, "sources"));
    writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(assembleThemes(mapping, [source], "2026-10-16T07:00:00Z")));
    writeFileSync(join(dir, "sources/universes.json"), JSON.stringify({ universes: { test: ["PRIVATE"] } }));
    const r = loadThemeStrengthMemberships({ dataDir: dir, mapping, readFavorites: favorites });
    const pub = r.baskets.find(b => b.key === "test")!;
    expect(pub.members.map(m => m.symbol)).toEqual(["AAA", "BBB"]);
    expect(pub.sources[0]).toMatchObject({ asOf: "2026-10-15", excluded: { overseas: 3 } });
    expect(pub.scopeNote).toBe("Honest broad proxy.");
    const f = r.baskets.find(b => b.key === "favorites")!;
    expect(f.members).toHaveLength(2); expect(f.members[1]!.symbol).toBeNull();
    expect(f.members[1]!.identity!.sourceSymbol).toBe("FOREIGN");
    expect(f.members[1]!.reason).toBe("Foreign venue is unsupported.");
    const raw = readFileSync(join(dir, "sources/issuer-universes.json"), "utf8");
    expect(raw).not.toContain("Private fixture"); expect(raw).not.toContain('"curated"'); expect(raw).not.toContain('"favorites"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing and malformed Favorites remain explicit without breaking public or curated baskets", () => {
  const dir = temporary();
  try {
    mkdirSync(join(dir, "sources")); writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(assembleThemes(mapping, [source], "2026-10-16T07:00:00Z")));
    for (const [reader, reason] of [[() => undefined, "missing"], [() => { throw new Error("private parser input must stay private"); }, "malformed"]] as const) {
      const r = loadThemeStrengthMemberships({ dataDir: dir, mapping, readFavorites: reader });
      expect(r.baskets.find(b => b.key === "favorites")!.unavailableReason).toContain(reason);
      expect(r.baskets.find(b => b.key === "test")!.members).toHaveLength(2);
      expect(r.baskets.find(b => b.key === "curated")!.members[0]).toMatchObject({ symbol: "CCC", reason: "Public fixture business.", sourceUrl: "https://example.test/products" });
      expect(JSON.stringify(r)).not.toContain("private parser input");
    }
    writeFileSync(join(dir, "sources/issuer-universes.json"), "broken");
    const invalid = loadThemeStrengthMemberships({ dataDir: dir, mapping, readFavorites: favorites });
    expect(invalid.baskets.find(b => b.key === "test")!.unavailableReason).toContain("invalid");
    expect(invalid.baskets.find(b => b.key === "favorites")!.members).toHaveLength(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("default runtime reader uses only the guarded private Favorites file and never a legacy custom list", () => {
  const dir = temporary();
  const run = () => {
    const r = Bun.spawnSync({ cmd: ["bun", "-e", "import{loadThemeStrengthMemberships}from'./src/data/theme-strength-membership';console.log(JSON.stringify(loadThemeStrengthMemberships().baskets.find(b=>b.key==='favorites')))"], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir } });
    expect(r.exitCode).toBe(0); return JSON.parse(r.stdout.toString());
  };
  try {
    expect(run().unavailableReason).toContain("missing");
    writeFileSync(join(dir, "owner-watchlist.json"), JSON.stringify(favorites()));
    expect(run().members).toHaveLength(2);
    writeFileSync(join(dir, "owner-watchlist.json"), '{"entries":["PRIVATE BROKEN VALUE"]}');
    const r = run(); expect(r.unavailableReason).toContain("malformed"); expect(JSON.stringify(r)).not.toContain("PRIVATE BROKEN VALUE");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("approved mapping has exactly 31 slots, public seven-company list, exact curated members and no inverse/custom", () => {
  const m = themeETFConfig();
  expect(Object.keys(m.themes)).toHaveLength(31); expect(m.themes.inverse).toBeUndefined(); expect(m.themes.custom).toBeUndefined();
  expect(m.themes.mag7!.members!.map(x => x.symbol)).toEqual(["AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA"]);
  expect(m.themes.memory!.members!.map(x => x.symbol)).toEqual(["MU", "SNDK", "RMBS", "SIMO", "MRAM"]);
  expect(m.themes.photonics!.members!.map(x => x.symbol)).toEqual(["COHR", "LITE", "AAOI", "IPGP", "POET", "CIEN", "FN", "GLW"]);
  for (const key of ["memory", "photonics"]) for (const member of m.themes[key]!.members!) { expect(member.reason.length).toBeGreaterThan(20); expect(member.sourceUrl).toStartWith("https://"); }
  expect(m.themes.glp1!.funds).toEqual(["OZEM"]); expect(m.themes.solar!.funds).toEqual(["TAN"]); expect(m.themes.drones!.funds).toEqual(["DRNZ"]);
  expect(m.themes.favorites!.members).toBeUndefined(); expect(m.themes.favorites!.runtime).toBe("favorites");
  const dir = temporary();
  try { expect(loadThemeStrengthMemberships({ dataDir: dir, mapping: m, readFavorites: () => undefined }).baskets).toHaveLength(31); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
