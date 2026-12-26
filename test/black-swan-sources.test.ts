import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, readConfig } from "../src/black-swan/config";
import { DAY, HOUR } from "../src/black-swan/model";
import { statusSignals } from "../src/black-swan/sources";

const now = Date.parse("2026-10-23T18:00:00Z");
const config = () => structuredClone(defaults);
const nasdaq = defaults.sources.find(s => s.id === "nasdaq")!;
const rss = (title: string, body: string, time = new Date(now - 3 * HOUR).toUTCString()) =>
  `<rss><channel><item><title>${title}</title><description><![CDATA[${body}]]></description><pubDate>${time}</pubDate></item></channel></rss>`;

// Public notice titles and parsed bodies exercise source classification.
const notices = [
  {
    title: "Security Addition Release: APXC",
    body: "Time Market Message 08:33:58 NASDAQ Apex Critical Metals Corp. (APXC) will be released on NASDAQ today for quotation at 10:10 ET and trading at approximately 10:20 ET. Orders are now being accepted. Please call 877-308-0523 if you have any questions. Reminder: Trading prohibited during quote-only period. Per Rule 4120(c)(9), this new issue is eligible for participation in the IPO Cross.",
    time: "Fri, 23 Oct 2026 12:33:58 GMT",
  },
  {
    title: "IPO Notice: APXC is Now Open for Trading",
    body: "Time Market Message 10:21:54 NASDAQ IPO Notice Update: The initial public offering of APEX CRITICAL ADS - APXC has officially opened for trading. Time: 10:20:03 Price: $8.89 Shares:3,390 For additional information please contact Nasdaq Trading Services at (212) 231-5180.",
    time: "Fri, 23 Oct 2026 14:21:54 GMT",
  },
];

describe("Nasdaq system-status qualification", () => {
  for (const notice of notices) test(`${notice.title} never becomes an outage`, () => {
    const c = config();
    for (const severity of ["strict", "broad"] as const) {
      c.severity = severity;
      const raw = rss(notice.title, notice.body, notice.time);
      expect(statusSignals(raw, nasdaq, c, now)).toEqual([]);
      expect(statusSignals(raw, nasdaq, c, Date.parse(notice.time) + 7 * DAY)).toEqual([]);
    }
  });

  test("routine notice families stay excluded even with incidental problem words", () => {
    for (const title of ["New Listing", "Listing Notice", "IPO Notice", "Security Addition", "Security Deletion", "Symbol Change", "Name Change"]) {
      expect(statusSignals(rss(title, "Critical trading system issue; quotation delayed."), nasdaq, config(), now)).toEqual([]);
    }
  });

  test("non-routine items require explicit problem wording", () => {
    for (const severity of ["strict", "broad"] as const) {
      const c = config(); c.severity = severity;
      expect(statusSignals(rss("Trading update", "Critical trading service announcement."), nasdaq, c, now)).toEqual([]);
    }
  });

  test("an actual market-wide halt still qualifies immediately", () => {
    const raw = rss("Market-wide trading halt", "All trading halted following a market-wide circuit breaker.", new Date(now - 60_000).toUTCString());
    expect(statusSignals(raw, nasdaq, config(), now)[0]?.thresholds).toEqual(["market-wide-halt"]);
  });

  test("system-problem words retain the existing severity and duration gates", () => {
    for (const problem of defaults.words.nasdaqProblem) {
      expect(statusSignals(rss("Nasdaq service alert", `Critical trading service: ${problem}.`), nasdaq, config(), now)).toHaveLength(1);
    }
    const raw = rss("Nasdaq system issue", "Major trading outage.", new Date(now - 60_000).toUTCString());
    expect(statusSignals(raw, nasdaq, config(), now)).toEqual([]);
    expect(statusSignals(rss("Nasdaq system issue", "Minor trading outage."), nasdaq, config(), now)).toEqual([]);
    expect(statusSignals(rss("Nasdaq system issue resolved", "Major trading outage restored."), nasdaq, config(), now)).toEqual([]);
  });

  test("other status feeds retain their existing qualification", () => {
    const azure = defaults.sources.find(s => s.id === "azure")!;
    expect(statusSignals(rss("Trading update", "Critical trading service announcement."), azure, config(), now)).toHaveLength(1);
    expect(statusSignals(rss("New listing", "Major trading outage."), azure, config(), now)).toHaveLength(1);
  });
});

test("old private configs get only the new Nasdaq defaults without a disk rewrite", () => {
  const root = mkdtempSync(join(tmpdir(), "black-swan-config-"));
  const file = join(root, "config.json");
  const original = config();
  const legacy = JSON.parse(JSON.stringify(original));
  delete legacy.words.nasdaqRoutine;
  delete legacy.words.nasdaqProblem;
  const save = (c: unknown) => writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
  try {
    save(legacy);
    const before = readFileSync(file, "utf8");
    expect(readConfig(root)).toEqual(original);
    expect(readFileSync(file, "utf8")).toBe(before);
    save({ ...legacy, words: { ...legacy.words, nasdaqProblem: ["custom interruption"] } });
    expect(readConfig(root).words.nasdaqProblem).toEqual(["custom interruption"]);
    save({ ...legacy, words: { ...legacy.words, nasdaqProblem: null } });
    expect(() => readConfig(root)).toThrow();
    delete legacy.words.core;
    save(legacy);
    expect(() => readConfig(root)).toThrow();
  } finally {
    rmSync(root, { recursive: true });
  }
});
