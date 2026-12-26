import { expect, test } from "bun:test";
import { fitBtcBands, type BtcDailyClose } from "../src/calc/btc-bands";
import { refreshBtcDaily, validateBtcDaily } from "../src/data/btc-daily";

const origin = Date.parse("2009-01-03");
const samples: BtcDailyClose[] = ["2015-01-01", "2016-04-03", "2017-07-09", "2018-03-04", "2019-01-06"].map((date, i) => ({ date, close: 10 ** (2 + 1.3 * Math.log10((Date.parse(date) - origin) / 864e5) + [0, .3, -.2, .5, .1][i]!) }));
const target = "2019-01-06", lines = [5, 25, 75, 95];

test("exact LP objectives agree with an independent exhaustive two-point regression on synthetic data", async () => {
  const weights = [1, 2, 0, 3, 1];
  const fit = await fitBtcBands(samples, target, lines, weights);
  const x = samples.map(r => Math.log10((Date.parse(r.date) - origin) / 864e5)), y = samples.map(r => Math.log10(r.close));
  for (const b of fit.bands) {
    const q = b.percentile / 100;
    let best = Infinity;
    for (let i = 0; i < x.length; i++) for (let j = i + 1; j < x.length; j++) {
      const slope = (y[j]! - y[i]!) / (x[j]! - x[i]!), intercept = y[i]! - slope * x[i]!;
      const loss = y.reduce((n, v, k) => { const residual = v - intercept - slope * x[k]!; return n + weights[k]! * Math.max(q * residual, (q - 1) * residual); }, 0);
      best = Math.min(best, loss);
    }
    expect(b.objective).toBeCloseTo(best, 8);
    expect(b.dualityGap).toBeLessThan(1e-7);
  }
});

test("unweighted and unit-weight fits agree; future observations cannot change Sunday's fit", async () => {
  const unweighted = await fitBtcBands(samples, target, lines);
  const unit = await fitBtcBands(samples, target, lines, samples.map(() => 1));
  const future = await fitBtcBands([...samples, { date: "2020-01-01", close: 1e12 }], target, lines);
  expect(unweighted.weighted).toBe(false);
  expect(unweighted.bands.map(b => b.percentile)).toEqual(lines);
  for (let i = 0; i < lines.length; i++) {
    expect(unit.bands[i]!.priceUSD / unweighted.bands[i]!.priceUSD).toBeCloseTo(1, 9);
    expect(future.bands[i]!.priceUSD / unweighted.bands[i]!.priceUSD).toBeCloseTo(1, 9);
  }
});

test("known synthetic power law recovers intercept and slope for every line", async () => {
  const exact = samples.map(r => ({ ...r, close: 10 ** (-1 + 2 * Math.log10((Date.parse(r.date) - origin) / 864e5)) }));
  const fit = await fitBtcBands(exact, target, lines);
  for (const b of fit.bands) { expect(b.slope).toBeCloseTo(2, 8); expect(b.priceUSD / exact.at(-1)!.close).toBeCloseTo(1, 8); }
});

test("fit rejects unavailable Sundays, short history, invalid weights and unordered observations", async () => {
  await expect(fitBtcBands(samples, "2019-01-07", lines)).rejects.toThrow("Sunday");
  await expect(fitBtcBands(samples.slice(1), target, lines)).rejects.toThrow("four years");
  await expect(fitBtcBands(samples.slice(0, -1), target, lines)).rejects.toThrow("through Sunday");
  await expect(fitBtcBands(samples, target, lines, [-1, 1, 1, 1, 1])).rejects.toThrow("weights");
  await expect(fitBtcBands(samples, target, lines, [0, 0, 0, 0, 0])).rejects.toThrow("positive observation");
  await expect(fitBtcBands(samples.toReversed(), target, lines)).rejects.toThrow("ordered");
  for (const wrong of [[], [0], [100]]) await expect(fitBtcBands(samples, target, wrong)).rejects.toThrow("percentiles");
});

test("free source uses printed UTC dates, paginates, accepts nanosecond zeros and rejects gaps", async () => {
  const requests: string[] = [];
  const fake = (async (url: URL) => {
    requests.push(String(url));
    const data = requests.length === 1 ? [{ time: "2010-07-18T00:00:00.000000000Z", PriceUSD: "2" }]
      : [{ time: "2010-07-19T00:00:00Z", PriceUSD: "3" }];
    return Response.json({ data, next_page_url: requests.length === 1 ? "/v4/timeseries/asset-metrics?page=2" : null });
  }) as typeof fetch;
  expect(await refreshBtcDaily("2010-07-19", fake)).toEqual([{ date: "2010-07-18", close: 2 }, { date: "2010-07-19", close: 3 }]);
  expect(requests[0]).toContain("end_time=2010-07-19");
  expect(requests[0]).toContain("frequency=1d");
  expect(() => validateBtcDaily([{ date: "2010-07-18", close: 2 }, { date: "2010-07-20", close: 3 }], "2010-07-20")).toThrow("missing");
  await expect(refreshBtcDaily("2010-07-18", (async () => Response.json({ data: [], next_page_url: "https://example.com/wrong" })) as unknown as typeof fetch)).rejects.toThrow("pagination destination");
});

test("a zero cache time asks the source again; the default keeps the hour's cached answer", async () => {
  let asked = 0;
  const fake = (async () => { asked++; return Response.json({ data: [{ time: "2010-07-18T00:00:00Z", PriceUSD: "2" }], next_page_url: null }); }) as unknown as typeof fetch;
  // Each through date is its own request address; these two appear in no other test.
  await expect(refreshBtcDaily("2010-07-21", fake, 0)).rejects.toThrow("required UTC close is unavailable");
  await expect(refreshBtcDaily("2010-07-21", fake, 0)).rejects.toThrow("required UTC close is unavailable");
  expect(asked).toBe(2);
  await expect(refreshBtcDaily("2010-07-22", fake)).rejects.toThrow("required UTC close is unavailable");
  await expect(refreshBtcDaily("2010-07-22", fake)).rejects.toThrow("required UTC close is unavailable");
  expect(asked).toBe(3);
});
