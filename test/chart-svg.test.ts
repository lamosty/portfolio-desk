import { expect, test } from "bun:test";
import { CHART_NOTE, renderChartSvg, type ChartInput } from "../src/chart-svg";

const input: ChartInput = { symbol: "AAA", name: "Example & Sons", timeframe: "weekly", candles: [
  { date: "2024-01-05", open: 10, high: 12, low: 9, close: 11, partial: false },
  { date: "2025-01-03", open: 11, high: 14, low: 10, close: 13, partial: true },
], range: { top: 12, bottom: 10, start: "2024-01-05", end: "2024-12-27", break: { date: "2025-01-03", direction: "up", close: 13 } } };

test("SVG renders the range, break, dated title, close, axes and existing caption", () => {
  const svg = renderChartSvg(input);
  for (const value of ['width="1200" height="675"', 'data-range="band"', "Range top 12.0", "Range bottom 10.0", 'data-break="marker"', "broke out Jan 2025", "Example &amp; Sons · AAA · weekly", "2024-01-05 to 2025-01-03", "this week&apos;s candle is still open", "Last 13.0", "linear price scale", ">2024<", ">2025<"]) expect(svg).toContain(value);
  expect(svg.replace(/<[^>]*>/g, "").replace(/\n/g, " ")).toContain(CHART_NOTE);
  expect(svg).not.toContain("NaN"); expect(svg).not.toContain("http://fonts");
});

test("Book prices draw dashed lines; off-scale and percentage conditions stay in the legend", () => {
  const svg = renderChartSvg({ ...input, levels: [
    { symbol: "AAA", op: "above", level: 12, basis: "close", note: "Results <improve>", until: "2025-04-01" },
    { symbol: "AAA", op: "below", level: 2, basis: "touch", note: "Off scale" },
    { symbol: "AAA", op: "dropPct", level: 10, basis: "close", note: "Relative condition" },
    { symbol: "OTHER", op: "above", level: 12, basis: "touch", note: "Wrong symbol" },
  ] });
  expect(svg.match(/data-book="level"/g)?.length).toBe(1);
  expect(svg.match(/data-book="legend"/g)?.length).toBe(2);
  for (const value of ["$12.0 close line · Results &lt;improve&gt; · until 1 Apr", "$2.0 intraday line · Off scale", "drop 10.0% close line · Relative condition"]) expect(svg).toContain(value);
  expect(svg).toMatch(/<text x="1034" y="[^"]+" data-axis-label="book" text-anchor="end"/);
  expect(svg).not.toContain("above "); expect(svg).not.toContain("below ");
  expect(svg).not.toContain("Wrong symbol");
});

test("log scale switches only above three, and downward breaks and still-inside labels render", () => {
  const svg = renderChartSvg({ ...input, timeframe: "monthly", candles: [...input.candles, { date: "2025-02-28", open: 20, high: 40, low: 10, close: 35, partial: false }], range: { ...input.range!, break: { date: "2025-02-28", direction: "down", close: 9 } } });
  expect(svg).toContain("log price scale"); expect(svg).toContain("broke down Feb 2025");
  const { break: _, ...range } = input.range!;
  expect(renderChartSvg({ ...input, range })).toContain("still inside");
});

test("off-scale labels preserve expiry after a long clipped note and escape embedded markup", () => {
  const svg = renderChartSvg({ ...input, levels: [{ symbol: "AAA", op: "above", level: 99999, basis: "close", note: "<script>" + "a".repeat(80), until: "2025-04-01" }] });
  expect(svg).toContain("until 1 Apr"); expect(svg).toContain("&lt;script&gt;"); expect(svg).not.toContain("<script>"); expect(svg).not.toContain("a".repeat(41));
});

test("price ticks use round linear steps and 1-2-5 log steps, with consistent precision", () => {
  const ticks = (svg: string) => [...svg.matchAll(/data-axis-label="tick"[^>]*>([^<]+)<\/text>/g)].map(m => m[1]!);
  const log = renderChartSvg({ ...input, candles: [{ date: "2024-01-05", low: 40, high: 900, close: 800, partial: false }] });
  expect(ticks(log)).toEqual(["1,000", "500", "200", "100", "50.0"]);
  const narrowLog = renderChartSvg({ ...input, candles: [{ date: "2024-01-05", low: 220, high: 700, close: 650, partial: false }] });
  expect(ticks(narrowLog)).toEqual(["600", "500", "300"]);
  const linear = ticks(renderChartSvg(input));
  expect(linear.length).toBeGreaterThan(2);
  for (const label of [...linear, ...ticks(log)]) {
    const n = Number(label.replaceAll(",", ""));
    expect(label).toMatch(n >= 100 ? /^[\d,]+$/ : /^\d+\.\d$/);
    if (n >= 100) expect(n % 100).toBe(0);
  }
});

test("last, Book, range and tick labels share a 14-pixel minimum gap and moved labels have leaders", () => {
  const svg = renderChartSvg({ ...input, candles: [{ date: "2025-01-03", low: 100, high: 150, close: 123.5, partial: false }],
    range: { start: "2025-01-03", end: "2025-01-03", top: 124, bottom: 120 }, levels: [
      { symbol: "AAA", op: "above", level: 124, basis: "close", note: "Fictional test", until: "2025-04-01" },
      { symbol: "AAA", op: "below", level: 125, basis: "touch", note: "Another test" },
    ] });
  const labels = [...svg.matchAll(/<text x="[^"]+" y="([^"]+)" data-axis-label="([^"]+)"/g)];
  expect(new Set(labels.map(m => m[2]))).toEqual(new Set(["tick", "range", "book", "last"]));
  const ys = labels.map(m => Number(m[1])).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i++) expect(ys[i]! - ys[i - 1]!).toBeGreaterThanOrEqual(14);
  expect(svg).toContain("data-axis-leader=");
  expect(svg).toContain("$124 close line · Fictional test · until 1 Apr");
  expect(svg).toContain("$125 intraday line · Another test");
});

test("plot fills the space above the caption and reserves only needed legend rows", () => {
  const height = (svg: string) => Number(svg.match(/<clipPath id="plot"><rect[^>]+height="([^"]+)"/)![1]);
  const noLegend = renderChartSvg(input), withLegend = renderChartSvg({ ...input, levels: [{ symbol: "AAA", op: "above", level: 50, basis: "close", note: "Off scale" }] });
  expect(height(noLegend)).toBe(473); expect(height(withLegend)).toBe(451);
  const monthly = renderChartSvg({ ...input, timeframe: "monthly" });
  expect(monthly).toContain("this month&apos;s candle is still open");
  expect(monthly).not.toContain("final candle partial");
});

test("short and flat histories render honestly; absent histories fail", () => {
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles: [{ date: "2025-01-03", close: 10, partial: false }] });
  expect(svg).toContain("2025-01-03 to 2025-01-03"); expect(svg).not.toContain("NaN"); expect(svg).not.toContain("Infinity");
  expect(() => renderChartSvg({ ...input, candles: [] })).toThrow("No complete");
});

test("Book expiry is inclusive at the picture date and filters both plotted and legend levels", () => {
  const levels = [
    { symbol: "AAA", op: "above" as const, level: 12, basis: "close" as const, note: "Expired in plot", until: "2025-01-02" },
    { symbol: "AAA", op: "above" as const, level: 99, basis: "close" as const, note: "Expired in legend", until: "2025-01-02" },
    { symbol: "AAA", op: "above" as const, level: 12, basis: "close" as const, note: "Valid through today", until: "2025-01-03" },
    { symbol: "AAA", op: "above" as const, level: 11, basis: "close" as const, note: "No expiry" },
  ];
  const original = structuredClone(levels), svg = renderChartSvg({ ...input, levels });
  expect(svg).not.toContain("Expired in"); expect(svg).toContain("Valid through today"); expect(svg).toContain("No expiry");
  expect(levels).toEqual(original);
});
