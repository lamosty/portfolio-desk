import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { liquidityStudyLabel } from "../src/calc/liquidity";
import { buckets, entryAfter, fifthCutoffs, labelSentence, observations, reverseRepoAt, runStudy, separateWindows, verdict, weeklyChanges, writeStudy, type Buckets, type Obs } from "../scripts/liquidity-study";

const ob = (start: number, end: number, ret: number, chg4w = 0, chg4wPct = 0): Obs => ({ week: "2020-01-01", chg4w, chg4wPct, start, end, ret });
const bucketsWith = (dropMedian: number, allMedian: number, windows: number): Buckets => {
  const s = (m: number) => ({ medianPct: m, meanPct: m, positiveShare: 0.5, weeks: windows, windows });
  return { down200: s(dropMedian), bottomFifth: s(0), middleFifths: s(0), topFifth: s(0), all: s(allMedian) };
};

describe("liquidity study", () => {
  test("windows that overlap count once", () => {
    expect(separateWindows([ob(0, 63, 1), ob(5, 68, 1), ob(63, 126, 1), ob(100, 163, 1), ob(130, 193, 1)])).toBe(3);
  });

  test("the label rule needs the same direction, the size and ten windows in both halves", () => {
    expect(verdict(bucketsWith(-2, 3, 12), bucketsWith(-1.5, 3, 12), 3).verdict).toBe("Tested");
    expect(verdict(bucketsWith(-2, 3, 12), bucketsWith(1, 3, 12), 3).verdict).toBe("No tested edge");
    expect(verdict(bucketsWith(-2, 3, 12), bucketsWith(8, 3, 12), 3).verdict).toBe("No tested edge");
    expect(verdict(bucketsWith(-2, 3, 9), bucketsWith(-2, 3, 12), 3).verdict).toBe("No tested edge");
    expect(verdict(bucketsWith(0.9, 3, 12), bucketsWith(0.5, 3, 12), 1).verdict).toBe("Tested");
  });

  test("blank reverse repo days before the daily program count as zero, recent ones carry", () => {
    const rrp = [{ date: "2009-01-05", value: 4 }, { date: "2014-01-06", value: 100 }];
    expect(reverseRepoAt(rrp, ["2009-01-07", "2009-03-04", "2014-01-08"]).map(o => o.value)).toEqual([4, 0, 100]);
  });

  test("entry is the first close after the publication Thursday, and buckets split by billions and by fifths", () => {
    expect(entryAfter("2020-03-04")).toBe("2020-03-05");
    const wed = ["2020-01-01", "2020-01-08", "2020-01-15", "2020-01-22", "2020-01-29", "2020-02-05", "2020-02-12"];
    const level = [4000, 4000, 4000, 4000, 3700, 3800, 4300];
    const x = { balanceSheet: wed.map((date, i) => ({ date, value: level[i]! * 1000 })),
      treasuryAccount: wed.map(date => ({ date, value: 0 })), reverseRepo: wed.map(date => ({ date, value: 0 })) };
    const weeks = weeklyChanges(x, "2020-01-01");
    expect(weeks.map(w => w.chg4w)).toEqual([-300, -200, 300]);
    const closes = Array.from({ length: 60 }, (_, i) => ({ date: new Date(Date.UTC(2020, 0, 2 + i)).toISOString().slice(0, 10), close: 100 + i }));
    const obs = observations(weeks, closes, { asset: "nasdaq100", name: "t", months: 1, tradingDays: 2 });
    expect(obs[0]!.start).toBe(closes.findIndex(c => c.date === "2020-01-31"));
    const b = buckets(obs, fifthCutoffs(weeks));
    expect([b.down200.weeks, b.all.weeks]).toEqual([2, 3]);
  });

  test("the result file is private, carries the label the line reads, and the sentence gives the sample", () => {
    const sentence = labelSentence("No tested edge", "2009", bucketsWith(3.1, 4, 31));
    expect(sentence).toBe("No tested edge: since 2009, 4-week drops of $200 billion or more were followed by a median 3-month Nasdaq 100 return of 3.1% against 4.0% for all weeks (31 separate windows).");
    const dir = mkdtempSync(join(tmpdir(), "liquidity-study-"));
    try {
      const empty = { balanceSheet: [], treasuryAccount: [], reverseRepo: [] };
      const file = writeStudy(dir, runStudy(empty, { nasdaq100: [], bitcoin: [] }, "2026-12-12T00:00:00Z"));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(liquidityStudyLabel(saved)).toBe(saved.label);
      expect(saved.label).toStartWith("No tested edge");
    } finally { rmSync(dir, { recursive: true }); }
  });
});
