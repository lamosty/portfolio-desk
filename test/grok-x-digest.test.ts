import { expect, test } from "bun:test";
import type { SavedAccountBook } from "../src/data/account-book";
import { grokXNote, validateGrokAnswer, type GrokItem, type GrokRunRecord } from "../src/data/grok-x";
import {
  buildGrokXDigest, classifyHoldingPost, DIGEST_MAX_WORDS, digestWordCount, holdingAliasMap, holdingWeightsFromBook,
  matchMacroEvents, previousSavedRun, type DigestHolding, type InstrumentMeta,
} from "../src/data/grok-x-digest";
import type { MacroEvent } from "../src/data/macro-events";

const mkItem = (id: string, over: Partial<GrokItem> = {}): GrokItem => ({
  handle: "wire_desk",
  postedAt: "2026-11-18T13:30:00.000Z",
  link: `https://x.com/wire_desk/status/${id}`,
  statusId: id,
  quote: "Default sample headline text for testing.",
  tickers: [],
  kind: "opinion",
  touches: [],
  ...over,
});

const mkRun = (startedAt: string, over: Partial<GrokRunRecord> = {}): GrokRunRecord => ({
  version: 1,
  type: "afternoon",
  startedAt,
  finishedAt: startedAt,
  seconds: 12,
  model: "grok-4.7",
  exit: 0,
  usage: {},
  lookbackHours: 12,
  handleCount: 5,
  tickerCount: 6,
  flags: { farside: false, afterClose: false },
  items: [],
  dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0 },
  farside: [],
  ...over,
});

const mkMacro = (over: Partial<MacroEvent> = {}): MacroEvent => ({
  id: "fed-rate-decision",
  title: "FOMC rate decision and guidance",
  atCet: "2026-11-18T20:00:00+01:00",
  status: "coming",
  outcomes: [
    { text: "Hold steady", odds: 70, oddsBy: "market", oddsSource: "CME" },
    { text: "Cut 25bp", odds: 30, oddsBy: "market", oddsSource: "CME" },
  ],
  holdings: ["AAA", "BBB"],
  shareOfPortfolio: 25,
  source: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
  ...over,
});

const SAMPLE_HOLDINGS: DigestHolding[] = [
  { symbol: "AAA", weight: 0.18 },
  { symbol: "BBB", weight: 0.14 },
  { symbol: "CCC", weight: 0.11 },
  { symbol: "DDD", weight: 0.09 },
  { symbol: "EEE", weight: 0.07 },
  { symbol: "FFF", weight: 0.05 },
  { symbol: "GGG", weight: 0.02 },
];

test("previousSavedRun skips noSave, failed, skipped, discover and opposing runs", () => {
  const r1 = mkRun("2026-11-18T05:34:00.000Z", { type: "morning" });
  const r2 = mkRun("2026-11-18T09:00:00.000Z", { type: "morning", noSave: true });
  const r3 = mkRun("2026-11-18T10:00:00.000Z", { type: "afternoon", exit: 1, error: "failed" });
  const r4 = mkRun("2026-11-18T11:00:00.000Z", { type: "afternoon", skipped: "usage cap" });
  const r5 = mkRun("2026-11-18T12:00:00.000Z", { type: "discover" });
  const r6 = mkRun("2026-11-18T13:00:00.000Z", { type: "opposing" });
  const r7 = mkRun("2026-11-18T14:10:00.000Z", { type: "afternoon" });
  expect(previousSavedRun([r1, r2, r3, r4, r5, r6, r7], r7.startedAt)?.startedAt).toBe(r1.startedAt);
  expect(previousSavedRun([r2, r3, r4, r5, r6], r7.startedAt)).toBeUndefined();
});

test("holdingWeightsFromBook ranks top company holdings, drops funds/crypto, and builds share-class aliases", () => {
  const book: SavedAccountBook = {
    kind: "reading",
    stamp: "2026-11-18T12:00:00.000Z",
    account: {
      account: "DEMO-1",
      fetchedAt: "2026-11-18T12:00:00.000Z",
      accounts: 1,
      baseCurrency: "EUR",
      netLiquidation: 100_000,
      totalCash: 5_000,
      fx: { USD: 0.9 },
      fills: [],
      positions: [
        { symbol: "IDXF", secType: "STK", currency: "EUR", quantity: 100, marketPrice: 300, marketValue: 30_000, avgCost: 250, unrealizedPnl: 5000 },
        { symbol: "BTCE", secType: "STK", currency: "EUR", quantity: 100, marketPrice: 200, marketValue: 20_000, avgCost: 150, unrealizedPnl: 5000 },
        { symbol: "DUAL", secType: "STK", currency: "USD", quantity: 100, marketPrice: 100, marketValue: 10_000, avgCost: 80, unrealizedPnl: 2000 },
        { symbol: "BIGC", secType: "STK", currency: "USD", quantity: 200, marketPrice: 100, marketValue: 20_000, avgCost: 90, unrealizedPnl: 2000 },
        { symbol: "TINY.RST", secType: "STK", currency: "USD", quantity: 10, marketPrice: 10, marketValue: 100, avgCost: 10, unrealizedPnl: 0 },
      ],
    },
  };
  const instruments: Record<string, InstrumentMeta> = {
    IDXF: { name: "Index Fund", kind: "fund", currency: "EUR" },
    BTCE: { name: "Coin ETP", kind: "crypto", currency: "EUR" },
    DUAL: { name: "Dual Corp", kind: "company", currency: "USD" },
    DUALA: { name: "Dual Corp", kind: "company", currency: "USD" },
    BIGC: { name: "Big Co", kind: "company", currency: "USD" },
  };
  const holdings = holdingWeightsFromBook(book, instruments);
  expect(holdings.map(h => h.symbol)).toEqual(["BIGC", "DUAL"]);
  expect(holdings[0]!.weight).toBeCloseTo(0.18, 4);
  expect(holdings[0]!.name).toBe("Big Co");
  expect(holdings[1]!.name).toBe("Dual Corp");
  expect(holdings[1]!.aliases).toEqual(["DUALA"]);

  const aliases = holdingAliasMap(holdings);
  expect(aliases.get("DUALA")).toBe("DUAL");

  const now = Date.parse("2026-11-18T14:00:00Z");
  const validated = validateGrokAnswer({
    items: [{
      handle: "wire_desk",
      postedAt: "2026-11-18T13:00:00Z",
      link: "https://x.com/wire_desk/status/901",
      quote: "Dual Corp wins cloud contract",
      tickers: ["DUALA"],
      kind: "fact",
      lean: { DUALA: "neutral" },
    }],
  }, { reported: new Set(), tickers: ["BIGC", "DUAL"], aliases, windowStart: now - 12 * 3600e3, now });
  expect(validated.items[0]!.touches).toEqual(["DUAL"]);
});

test("crowd lean tracks six biggest holdings plus BTC with counts and change vs previous saved read", () => {
  const previous = mkRun("2026-11-18T05:34:00.000Z", {
    items: [
      mkItem("10", { tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bearish" } }),
      mkItem("11", { tickers: ["BBB"], touches: ["BBB"], lean: { BBB: "bullish" } }),
      mkItem("12", { tickers: ["BTC"], lean: { BTC: "bullish" } }),
    ],
  });
  const current = mkRun("2026-11-18T14:10:00.000Z", {
    items: [
      mkItem("21", { tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bullish" } }),
      mkItem("22", { tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bullish" } }),
      mkItem("23", { tickers: ["BBB"], touches: ["BBB"], lean: { BBB: "bullish" } }),
      mkItem("24", { tickers: ["BBB"], touches: ["BBB"], lean: { BBB: "bearish" } }),
      mkItem("25", { tickers: ["BTC"], lean: { BTC: "bearish" } }),
      mkItem("26", { tickers: ["GGG"], touches: ["GGG"], lean: { GGG: "bullish" } }),
    ],
  });
  const d = buildGrokXDigest({ record: current, previous, holdings: SAMPLE_HOLDINGS });
  expect(d.hasLeans).toBe(true);
  expect(d.crowd.map(c => c.symbol)).toEqual(["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "BTC"]);
  expect(d.crowd.find(c => c.symbol === "AAA")).toMatchObject({
    label: "bullish", bullish: 2, bearish: 0, previous: { label: "bearish", bearish: 1 },
  });
  expect(d.crowd.find(c => c.symbol === "BBB")).toMatchObject({
    label: "mixed", bullish: 1, bearish: 1, previous: { label: "bullish", bullish: 1 },
  });
  expect(d.crowd.find(c => c.symbol === "BTC")).toMatchObject({
    label: "bearish", bearish: 1, previous: { label: "bullish", bullish: 1 },
  });
  expect(d.text).toContain("AAA bullish (2 bull; from bearish)");
  expect(d.text).toContain("BBB mixed (1 bull, 1 bear; from bullish)");
  expect(d.text).toContain("BTC bearish (1 bear; from bullish)");
  expect(d.text).not.toContain("GGG bullish");
  expect(d.wordCount).toBeLessThanOrEqual(DIGEST_MAX_WORDS);
});

test("run without leans states leans are missing clearly", () => {
  const current = mkRun("2026-11-18T14:10:00.000Z", {
    items: [
      mkItem("31", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA signed a five-year supply agreement." }),
    ],
  });
  const d = buildGrokXDigest({ record: current, holdings: SAMPLE_HOLDINGS });
  expect(d.hasLeans).toBe(false);
  expect(d.headline).toContain("leans missing");
  expect(d.text).toContain("Crowd lean: missing in this run record");
});

test("post selection follows stated priority rule and keeps higher tiers ahead of lower tiers", () => {
  const previous = mkRun("2026-11-18T05:34:00.000Z", {
    items: [
      mkItem("100", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA regulator clears factory expansion permit in Texas" }),
      mkItem("101", { kind: "fact", tickers: ["ZZZ"], quote: "ZZZ quarterly shipments rose 9% on new orders" }),
    ],
  });
  const current = mkRun("2026-11-18T14:10:00.000Z", {
    items: [
      // Tier 1 on AAA (new holding fact #1)
      mkItem("201", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA announces $4B wafer plant commitment.", postedAt: "2026-11-18T13:50:00.000Z" }),
      // Tier 1 on AAA (new holding fact #2, different story)
      mkItem("202", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA raises dividend 15% and sets buyback.", postedAt: "2026-11-18T13:40:00.000Z" }),
      // Tier 2 on AAA (same story as prior read 100)
      mkItem("203", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA regulator clears factory expansion permit in Texas today." }),
      // Tier 3 (new non-holding fact)
      mkItem("204", { kind: "fact", tickers: ["QQX"], quote: "Treasury auction clears 2bp through when-issued yield." }),
      // Tier 4 (strong lean opinion on BBB)
      mkItem("205", { kind: "opinion", tickers: ["BBB"], touches: ["BBB"], quote: "BBB setup looks great into spring.", lean: { BBB: "bullish" } }),
    ],
  });
  const d = buildGrokXDigest({ record: current, previous, holdings: SAMPLE_HOLDINGS });
  // Both Tier 1 AAA facts must beat Tier 2, Tier 3 and Tier 4; 3rd slot goes to Tier 2 holding fact (203).
  expect(d.picks.map(p => p.item.statusId)).toEqual(["201", "202", "203"]);
  expect(d.picks[0]!.reason).toContain("new holding fact on AAA");
  expect(d.picks[2]!.reason).toContain("holding fact on AAA");
  for (const p of d.picks) expect(d.text).toContain(p.item.link);

  // When only 1 holding fact exists, slots 2 and 3 fall through to new non-holding fact (Tier 3) and strong lean (Tier 4).
  const sparse = buildGrokXDigest({
    record: mkRun("2026-11-18T14:10:00.000Z", {
      items: [
        mkItem("301", { kind: "fact", tickers: ["CCC"], touches: ["CCC"], quote: "CCC files shelf offering for $300M." }),
        mkItem("302", { kind: "fact", tickers: ["ZZZ"], quote: "ZZZ quarterly shipments rose 9% on new orders." }), // seen in prior
        mkItem("303", { kind: "fact", tickers: ["QQX"], quote: "Central bank trims reverse repo rate 10bp." }),
        mkItem("304", { kind: "opinion", tickers: ["AAA"], touches: ["AAA"], quote: "AAA margins set to expand strongly.", lean: { AAA: "bullish" } }),
      ],
    }),
    previous,
    holdings: SAMPLE_HOLDINGS,
  });
  expect(sparse.picks.map(p => p.item.statusId)).toEqual(["301", "303", "304"]);
  expect(sparse.picks[1]!.tier).toBe(3);
  expect(sparse.picks[2]!.tier).toBe(4);
  expect(sparse.picks[2]!.reason).toBe("bullish lean on AAA");
});

test("macro event matching includes only facts and avoids false positives on unrelated holding posts", () => {
  const events: MacroEvent[] = [
    mkMacro({ id: "fomc", title: "FOMC rate decision", holdings: ["AAA", "BBB"] }),
    mkMacro({ id: "export-rules", title: "Chip export controls review", holdings: ["CCC"] }),
  ];
  const items: GrokItem[] = [
    // Opinion mentioning FOMC must NOT match.
    mkItem("401", { kind: "opinion", tickers: ["AAA"], touches: ["AAA"], quote: "I think the FOMC rate decision will surprise hawks." }),
    // Fact matching FOMC title word matches.
    mkItem("402", { kind: "fact", tickers: ["SPX"], quote: "FOMC holds policy rate steady at 4.25%." }),
    // Fact touching AAA with unrelated product news must NOT match FOMC.
    mkItem("403", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA opens new logistics hub in Ohio." }),
    // Fact touching CCC + title word "export" matches export-rules.
    mkItem("404", { kind: "fact", tickers: ["CCC"], touches: ["CCC"], quote: "Commerce department updates CCC export license terms." }),
  ];
  const matched = matchMacroEvents(items, events);
  expect(matched.map(m => [m.item.statusId, m.events.map(e => e.id)])).toEqual([
    ["402", ["fomc"]],
    ["404", ["export-rules"]],
  ]);
});

test("digest stays within 150 words under heavy load without breaking x.com links, and grokXNote puts it at the top", () => {
  const prevItems: GrokItem[] = [
    ...SAMPLE_HOLDINGS.slice(0, 6).map((h, i) => mkItem(`p${i}`, { tickers: [h.symbol], touches: [h.symbol], lean: { [h.symbol]: i % 2 === 0 ? "bearish" : "bullish" } })),
    mkItem("pbtc", { tickers: ["BTC"], lean: { BTC: "bearish" } }),
  ];
  const curItems: GrokItem[] = [];
  for (let i = 0; i < 16; i++) {
    const sym = SAMPLE_HOLDINGS[i % 6]!.symbol;
    curItems.push(mkItem(`c${i}`, {
      kind: "fact",
      tickers: [sym],
      touches: [sym],
      quote: `${sym} reported quarterly update number ${i} with revenue growth, operating leverage, new enterprise contracts and raised guidance across regions.`,
      lean: { [sym]: i % 3 === 0 ? "bearish" : "bullish" },
    }));
  }
  curItems.push(
    mkItem("cbtc1", { kind: "opinion", tickers: ["BTC"], quote: "Bitcoin breakout looks strong.", lean: { BTC: "bullish" } }),
    mkItem("cbtc2", { kind: "opinion", tickers: ["BTC"], quote: "Bitcoin bid remains steady.", lean: { BTC: "bullish" } }),
    mkItem("cm1", { kind: "fact", tickers: ["SPX"], quote: "FOMC holds benchmark rate unchanged and publishes updated projections." }),
    mkItem("cm2", { kind: "fact", tickers: ["OIL"], quote: "OPEC confirms monthly production quota extension through next quarter." }),
  );
  const events: MacroEvent[] = [
    mkMacro({ id: "fomc", title: "Federal Open Market Committee FOMC rate decision and projections", holdings: ["AAA"] }),
    mkMacro({ id: "opec", title: "OPEC ministerial production quota meeting", holdings: [] }),
  ];
  const digest = buildGrokXDigest({
    record: mkRun("2026-11-18T14:10:00.000Z", {
      items: curItems,
      farside: [{ date: "2026-11-17", funds: { FND: 120 }, totalUsdM: 120, link: "https://x.com/FarsideUK/status/99", postedAt: "2026-11-18T00:05:00.000Z" }],
    }),
    previous: mkRun("2026-11-18T05:34:00.000Z", { items: prevItems }),
    holdings: SAMPLE_HOLDINGS,
    macroEvents: events,
  });

  expect(digest.wordCount).toBeLessThanOrEqual(DIGEST_MAX_WORDS);
  expect(digestWordCount(digest.text)).toBe(digest.wordCount);
  expect(digest.headline).toBe(digest.text.split("\n")[0]!);
  expect(digest.picks.length).toBeGreaterThanOrEqual(2);
  for (const p of digest.picks) expect(digest.text).toContain(p.item.link);
  expect(digest.text).not.toMatch(/https:\/\/\S+…/);

  const note = grokXNote({
    items: curItems,
    farside: [{ date: "2026-11-17", funds: { FND: 120 }, totalUsdM: 120, link: "https://x.com/FarsideUK/status/99", postedAt: "2026-11-18T00:05:00.000Z" }],
    afterClose: [],
    digest,
    now: Date.parse("2026-11-18T14:15:00Z"),
    timeZone: "Europe/Berlin",
  })!;
  expect(note.headline).toBe(digest.headline);
  expect(note.body.startsWith(digest.text)).toBe(true);
  expect(note.body.indexOf(digest.text)).toBeLessThan(note.body.indexOf("Unverified posts from X, gathered by Grok; check before acting."));
  expect(note.body).toContain("Touching your holdings:");
});

test("classifyHoldingPost matches tickers, 4+-letter company first words, company handles, and marks 3+-holding unnamed facts market-wide", () => {
  const holdings: DigestHolding[] = [
    { symbol: "ALPH", weight: 0.22, name: "Alpha Paper" },
    { symbol: "LRKX", weight: 0.14, name: "Larkspur Foods" },
    { symbol: "HLWX", weight: 0.10, name: "Hollowell Ferries" },
    { symbol: "DUAL", weight: 0.08, name: "Dual Systems", aliases: ["DUALA"] },
    { symbol: "BIGC", weight: 0.06, name: "Big Co" },
  ];
  const accounts = [
    { symbol: "LRKX", handle: "LarkspurFoods" },
    { symbol: "DUALA", handle: "DualIR" },
  ];

  // $SYM and whole uppercase SYM match; lowercase, titlecase and substrings do not.
  expect(classifyHoldingPost(mkItem("n1", { kind: "fact", touches: ["LRKX"], quote: "$LRKX opens a second bakery." }), holdings, accounts))
    .toMatchObject({ named: ["LRKX"], bestHolding: "LRKX", namesHolding: true, marketWide: false });
  expect(classifyHoldingPost(mkItem("n2", { kind: "fact", touches: ["LRKX"], quote: "Shares of LRKX rose after guidance." }), holdings, accounts))
    .toMatchObject({ named: ["LRKX"], bestHolding: "LRKX", namesHolding: true, marketWide: false });
  expect(classifyHoldingPost(mkItem("n3", { kind: "fact", touches: ["LRKX"], quote: "lrkx and Lrkx and LRKX2 and XLRKX do not count." }), holdings, accounts))
    .toMatchObject({ named: [], bestHolding: "LRKX", namesHolding: false, marketWide: false });

  // Share-class alias in quote or companyAccounts resolves to canonical holding.
  expect(classifyHoldingPost(mkItem("n4", { kind: "fact", touches: ["DUAL"], quote: "$DUALA raises full-year outlook." }), holdings, accounts))
    .toMatchObject({ named: ["DUAL"], bestHolding: "DUAL", namesHolding: true });
  expect(classifyHoldingPost(mkItem("n5", { kind: "fact", handle: "dualir", touches: ["DUAL"], quote: "Q4 filing posted on investor site." }), holdings, accounts))
    .toMatchObject({ named: ["DUAL"], bestHolding: "DUAL", namesHolding: true });

  // 4+-letter first company name word matches case-insensitively (even beside CJK), while <4-letter first word is ignored.
  expect(classifyHoldingPost(mkItem("n6", { kind: "fact", touches: ["LRKX"], quote: "Larkspurが新しい倉庫を発表。" }), holdings, accounts))
    .toMatchObject({ named: ["LRKX"], bestHolding: "LRKX", namesHolding: true });
  expect(classifyHoldingPost(mkItem("n7", { kind: "fact", touches: ["BIGC"], quote: "Big rally across industrial stocks today." }), holdings, accounts))
    .toMatchObject({ named: [], bestHolding: "BIGC", namesHolding: false });

  // Company handle names the holding even when the quote mentions neither ticker nor name.
  expect(classifyHoldingPost(mkItem("n8", { kind: "fact", handle: "LarkspurFoods", touches: ["ALPH", "LRKX", "HLWX"], quote: "Our new cold store opens in May." }), holdings, accounts))
    .toMatchObject({ named: ["LRKX"], bestHolding: "LRKX", namesHolding: true, marketWide: false });

  // Multi-holding post picks heaviest named holding, falling back to heaviest touched when none is named.
  expect(classifyHoldingPost(mkItem("n9", { kind: "fact", touches: ["ALPH", "HLWX"], quote: "The port of Norvik orders two ferries from Hollowell." }), holdings, accounts))
    .toMatchObject({ touched: ["ALPH", "HLWX"], named: ["HLWX"], bestHolding: "HLWX", namesHolding: true, marketWide: false });
  expect(classifyHoldingPost(mkItem("n10", { kind: "fact", touches: ["ALPH", "HLWX"], quote: "Alpha and Hollowell both opened new offices." }), holdings, accounts))
    .toMatchObject({ named: ["ALPH", "HLWX"], bestHolding: "ALPH", namesHolding: true, marketWide: false });
  expect(classifyHoldingPost(mkItem("n11", { kind: "fact", touches: ["ALPH", "HLWX"], quote: "Transport shares slipped 1.3% in thin trading." }), holdings, accounts))
    .toMatchObject({ named: [], bestHolding: "ALPH", namesHolding: false, marketWide: false });

  // 3+ holdings naming none: market-wide for facts, not for opinions.
  const marketWideCls = classifyHoldingPost(mkItem("n12", { kind: "fact", touches: ["ALPH", "LRKX", "HLWX"], quote: "All three major indexes closed higher." }), holdings, accounts);
  expect(marketWideCls).toEqual({ touched: ["ALPH", "LRKX", "HLWX"], named: [], namesHolding: false, marketWide: true });
  expect(marketWideCls.bestHolding).toBeUndefined();
  expect(classifyHoldingPost(mkItem("n13", { kind: "opinion", touches: ["ALPH", "LRKX", "HLWX"], quote: "All three major indexes look strong." }), holdings, accounts))
    .toMatchObject({ named: [], bestHolding: "ALPH", namesHolding: false, marketWide: false });
});

test("replays digest ranking: named deal beats newer unnamed sector post, named multi-holding lands on named holding, and 8-holding index post moves to tier 3", () => {
  const holdings: DigestHolding[] = [
    { symbol: "ALPH", weight: 0.22, name: "Alpha Paper" },
    { symbol: "LRKX", weight: 0.14, name: "Larkspur Foods" },
    { symbol: "HLWX", weight: 0.10, name: "Hollowell Ferries" },
    { symbol: "CCCA", weight: 0.08, name: "Cobalt Grid" },
    { symbol: "DDDB", weight: 0.06, name: "Delta Power" },
    { symbol: "EEEC", weight: 0.05, name: "Echo Fiber" },
    { symbol: "FFFD", weight: 0.04, name: "Forge Cloud" },
    { symbol: "GGGE", weight: 0.03, name: "Granite Labs" },
  ];
  const companyAccounts = [{ symbol: "LRKX", handle: "LarkspurFoods" }];

  const unnamedSector = mkItem("s1", {
    handle: "sector_pulse",
    postedAt: "2026-11-18T19:50:00.000Z",
    link: "https://x.com/sector_pulse/status/s1",
    quote: "Food makers lagged the market, down 1.3% in a quiet session.",
    tickers: ["LRKX"],
    touches: ["LRKX"],
    kind: "fact",
  });
  const officialDeal = mkItem("s2", {
    handle: "LarkspurFoods",
    postedAt: "2026-11-18T15:28:00.000Z",
    link: "https://x.com/LarkspurFoods/status/s2",
    quote: "We have bought the Norvik pea plant for $310 million.",
    tickers: ["LRKX"],
    touches: ["LRKX"],
    kind: "fact",
  });
  const wireDeal = mkItem("s3", {
    handle: "wire_biz",
    postedAt: "2026-11-18T19:10:00.000Z",
    link: "https://x.com/wire_biz/status/s3",
    quote: "Larkspur has bought the Norvik pea plant for $310 million, its first abroad.",
    tickers: ["LRKX"],
    touches: ["LRKX"],
    kind: "fact",
  });
  const ferryOrder = mkItem("s4", {
    handle: "wire_desk",
    postedAt: "2026-11-18T18:30:00.000Z",
    link: "https://x.com/wire_desk/status/s4",
    quote: "The port of Norvik is ordering two ferries from Hollowell, sources say.",
    tickers: ["ALPH", "HLWX"],
    touches: ["ALPH", "HLWX"],
    kind: "fact",
  });
  const jpIndexPost = mkItem("s5", {
    handle: "jp_index_feed",
    postedAt: "2026-11-18T20:00:00.000Z",
    link: "https://x.com/jp_index_feed/status/s5",
    quote: "主要な株価指数は小幅に下落した。",
    tickers: holdings.map(h => h.symbol),
    touches: holdings.map(h => h.symbol),
    kind: "fact",
  });

  const d = buildGrokXDigest({
    record: mkRun("2026-11-18T21:24:00.000Z", { items: [unnamedSector, officialDeal, wireDeal, ferryOrder, jpIndexPost] }),
    holdings,
    companyAccounts,
  });

  // The 8-holding index post is market-wide, never counted as a holding fact.
  expect(d.holdingFacts.map(i => i.statusId).sort()).toEqual(["s1", "s2", "s3", "s4"]);
  expect(d.headline).toContain("4 holding facts (LRKX, HLWX)");

  // LRKX's key post is the Larkspur plant purchase (wireDeal), not the newer unnamed sector post;
  // the ferry order lands on HLWX instead of heavier ALPH.
  expect(d.picks[0]).toMatchObject({ item: { statusId: "s3" }, tier: 1, holding: "LRKX", reason: "new holding fact on LRKX" });
  expect(d.picks[1]).toMatchObject({ item: { statusId: "s4" }, tier: 1, holding: "HLWX", reason: "new holding fact on HLWX" });
  expect(d.picks[2]!.item.statusId).not.toBe("s5");

  // Even without the wire post, the older official company-account post still beats the newer unnamed sector post,
  // and a named smaller holding beats an unnamed heavier holding (names-the-holding precedes weight in sort).
  const heavierUnnamed = mkItem("s1b", {
    handle: "sector_pulse",
    postedAt: "2026-11-18T19:55:00.000Z",
    link: "https://x.com/sector_pulse/status/s1b",
    quote: "Paper makers slipped today, down 1.3%.",
    tickers: ["ALPH"],
    touches: ["ALPH"],
    kind: "fact",
  });
  const officialOnly = buildGrokXDigest({
    record: mkRun("2026-11-18T21:24:00.000Z", { items: [heavierUnnamed, unnamedSector, officialDeal] }),
    holdings,
    companyAccounts,
  });
  expect(officialOnly.picks[0]).toMatchObject({ item: { statusId: "s2" }, tier: 1, holding: "LRKX" });

  // Alone, the 8-holding index post ranks as a tier-3 new fact and is not counted as a holding fact;
  // on the next run, the same market-wide story is deduplicated.
  const indexOnly = buildGrokXDigest({
    record: mkRun("2026-11-18T21:24:00.000Z", { items: [jpIndexPost] }),
    holdings,
    companyAccounts,
  });
  expect(indexOnly.holdingFacts).toEqual([]);
  expect(indexOnly.headline).toContain("1 post, no holding facts");
  expect(indexOnly.picks).toHaveLength(1);
  expect(indexOnly.picks[0]).toMatchObject({ item: { statusId: "s5" }, tier: 3, reason: "new fact not in prior read" });
  expect(indexOnly.picks[0]!.holding).toBeUndefined();

  const repeatIndex = buildGrokXDigest({
    record: mkRun("2026-11-19T06:00:00.000Z", { items: [{ ...jpIndexPost, statusId: "s5-dup", link: "https://x.com/jp_index_feed/status/s5-dup", quote: "主要な株価指数は小幅に下落した。" }] }),
    previous: mkRun("2026-11-18T21:24:00.000Z", { items: [jpIndexPost] }),
    holdings,
    companyAccounts,
  });
  expect(repeatIndex.holdingFacts).toEqual([]);
  // Note: Japanese tokens with no ASCII >= 4 chars have empty storyWords, so test same-story dedup with an English market-wide fact too.
  const engMarket = mkItem("s6", {
    handle: "macro_desk",
    quote: "Major equity benchmarks rally broadly after Treasury yields ease.",
    tickers: holdings.map(h => h.symbol),
    touches: holdings.map(h => h.symbol),
    kind: "fact",
  });
  const repeatEng = buildGrokXDigest({
    record: mkRun("2026-11-19T06:00:00.000Z", { items: [{ ...engMarket, statusId: "s6-dup", link: "https://x.com/macro_desk/status/s6-dup" }] }),
    previous: mkRun("2026-11-18T21:24:00.000Z", { items: [engMarket] }),
    holdings,
    companyAccounts,
  });
  expect(repeatEng.picks).toEqual([]);
});

test("contrarian items stay out of followed crowd-lean counts and tier-4 picks, while contrarian facts remain facts", () => {
  const previous = mkRun("2026-11-18T05:34:00.000Z", {
    items: [
      mkItem("p1", { tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bearish" } }),
      mkItem("p2", { handle: "retail_fade", tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bullish" }, contrarian: true }),
      mkItem("p3", { handle: "retail_fade", tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bullish" }, contrarian: true }),
    ],
  });
  const current = mkRun("2026-11-18T14:10:00.000Z", {
    items: [
      mkItem("c1", { tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bearish" } }),
      mkItem("c2", { handle: "retail_fade", kind: "opinion", tickers: ["AAA"], touches: ["AAA"], quote: "AAA going to the moon", lean: { AAA: "bullish" }, contrarian: true }),
      mkItem("c3", { handle: "retail_fade", kind: "opinion", tickers: ["BBB"], touches: ["BBB"], quote: "BBB calls easy money", lean: { BBB: "bullish" }, contrarian: true }),
      mkItem("c4", { handle: "retail_fade", kind: "fact", tickers: ["CCC"], touches: ["CCC"], quote: "CCC filed Form 8-K announcing equity offering.", lean: { CCC: "bearish" }, contrarian: true }),
    ],
  });
  const d = buildGrokXDigest({ record: current, previous, holdings: SAMPLE_HOLDINGS });
  // AAA stays bearish (1 bear, steady vs prior 1 bear) despite contrarian bullish posts in both runs.
  expect(d.crowd.find(c => c.symbol === "AAA")).toMatchObject({
    label: "bearish", bullish: 0, bearish: 1, previous: { label: "bearish", bullish: 0, bearish: 1 },
  });
  // BBB and CCC stay quiet in followed crowd-lean counts.
  expect(d.crowd.find(c => c.symbol === "BBB")).toMatchObject({ label: "quiet", bullish: 0, bearish: 0 });
  expect(d.crowd.find(c => c.symbol === "CCC")).toMatchObject({ label: "quiet", bullish: 0, bearish: 0 });
  // Contrarian fact on CCC is treated like any other holding fact; contrarian opinions on AAA/BBB are never picked.
  expect(d.holdingFacts.map(i => i.statusId)).toEqual(["c4"]);
  expect(d.picks.map(p => p.item.statusId)).toEqual(["c4", "c1"]);

  // A run with only contrarian opinion items has quiet crowd lean and does not claim leans are missing.
  const contraOnly = buildGrokXDigest({
    record: mkRun("2026-11-18T18:00:00.000Z", {
      items: [mkItem("o1", { handle: "retail_fade", kind: "opinion", tickers: ["AAA"], touches: ["AAA"], lean: { AAA: "bullish" }, contrarian: true })],
    }),
    holdings: SAMPLE_HOLDINGS,
  });
  expect(contraOnly.hasLeans).toBe(false);
  expect(contraOnly.headline).not.toContain("leans missing");
  expect(contraOnly.crowd.every(c => c.label === "quiet")).toBe(true);
  expect(contraOnly.picks).toEqual([]);
});
