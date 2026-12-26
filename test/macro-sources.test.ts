import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macroSeriesSpec } from "../src/data/macro-series";
import { csvRows, parseBundesbankCsv, parseEcbCsv, yahooMacroRows } from "../src/data/macro-sources";

// Invented values in the providers' real reply shapes.
const ECB_HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS,OBS_CONF,OBS_PRE_BREAK,OBS_COM,TIME_FORMAT,BREAKS,COLLECTION,COMPILING_ORG,DISS_ORG,DOM_SER_IDS,PUBL_ECB,PUBL_MU,PUBL_PUBLIC,UNIT_INDEX_BASE,COMPILATION,COVERAGE,DECIMALS,NAT_TITLE,SOURCE_AGENCY,SOURCE_PUB,TITLE,TITLE_COMPL,UNIT,UNIT_MULT";
const ecbRow = (key: string, date: string, value: string) => `${key},D,USD,EUR,SP00,A,${date},${value},A,,,,P1D,,A,,,,,,,99Q1=100,,,4,,4F0,,US dollar/Euro ECB reference exchange rate,"ECB reference exchange rate, US dollar/Euro, 2.15 pm (C.E.T.)",USD,0`;
const ECB_KEY = "EXR.D.USD.EUR.SP00.A";
const BBK_ID = "BBSIS.D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A";
const bbk = (id = BBK_ID, descriptionLines = 8) => [
  `﻿"",${id},${id}_FLAGS`,
  `"",Invented title for a two-year yield / daily data,`,
  ...["Comment (in english),,", "Decimals,2,", "Time format code,P1D,", "category,ZRZS,", "unit,Prozent,", "unit multiplier,One,", "last update,2026-03-05 12:00:00,", "extra line,,"].slice(0, descriptionLines - 1),
  "2026-03-01,.,No value available", "2026-03-02,2.11,", "2026-03-03,-0.04,", "2026-03-04,0.00,",
].join("\r\n") + "\r\n";
const yahoo = (symbol: string, currency: string, timestamps: number[], closes: (number | null)[], timeZone = "America/New_York") =>
  ({ chart: { result: [{ meta: { symbol, currency, exchangeTimezoneName: timeZone }, timestamp: timestamps, indicators: { quote: [{ close: closes }] } }], error: null } });
const ny = (date: string) => Date.parse(`${date}T05:00:00Z`) / 1000;

test("the CSV splitter keeps quoted commas, doubled quotes and quoted line breaks in one field", () => {
  expect(csvRows("a,\"b, c\",\"say \"\"hi\"\"\"\r\nd,\"line\nbreak\",\n\n")).toEqual([["a", "b, c", "say \"hi\""], ["d", "line\nbreak", ""]]);
  expect(() => csvRows("a,\"open")).toThrow();
});

test("ECB rows come from the named columns, past a quoted title holding commas; another series is refused", () => {
  const text = [ECB_HEADER, ecbRow(ECB_KEY, "2026-03-02", "1.0794"), ecbRow(ECB_KEY, "2026-03-03", ""), ecbRow(ECB_KEY, "2026-03-04", "1.0812")].join("\n");
  expect(parseEcbCsv(text, ECB_KEY)).toEqual([{ date: "2026-03-02", value: 1.0794 }, { date: "2026-03-04", value: 1.0812 }]);
  expect(parseEcbCsv(ECB_HEADER, ECB_KEY)).toEqual([]);
  expect(() => parseEcbCsv([ECB_HEADER, ecbRow("EXR.D.GBP.EUR.SP00.A", "2026-03-02", "0.85")].join("\n"), ECB_KEY)).toThrow("another series");
  expect(() => parseEcbCsv([ECB_HEADER, ecbRow(ECB_KEY, "2026-03-02", "n/a")].join("\n"), ECB_KEY)).toThrow("not a number");
  expect(() => parseEcbCsv("KEY,TIME_PERIOD\nx,2026-03-02", ECB_KEY)).toThrow("column");
});

test("Bundesbank rows skip the byte-order mark, any number of description lines and the '.' days; another series is refused", () => {
  const rows = [{ date: "2026-03-02", value: 2.11 }, { date: "2026-03-03", value: -0.04 }, { date: "2026-03-04", value: 0 }];
  expect(parseBundesbankCsv(bbk(), BBK_ID)).toEqual(rows);
  expect(parseBundesbankCsv(bbk(BBK_ID, 5), BBK_ID)).toEqual(rows);
  expect(() => parseBundesbankCsv(bbk("BBSIS.D.I.ZST.ZI.EUR.S1311.B.A604.R05XX.R.A.A._Z._Z.A"), BBK_ID)).toThrow("another series");
  expect(() => parseBundesbankCsv(`"",${BBK_ID}\n2026-03-02,abc,`, BBK_ID)).toThrow("not a number");
});

test("Yahoo keeps settled closes above zero on the venue's day, and refuses another symbol or currency", () => {
  const brent = macroSeriesSpec("brent")!, gas = macroSeriesSpec("eu-gas")!;
  const payload = yahoo("BZ=F", "USD", [ny("2026-03-02"), ny("2026-03-03"), ny("2026-03-04"), ny("2026-03-05"), ny("2026-03-06")], [70.5, null, 0, 71.25, 72]);
  // 2026-03-06 is still trading in New York at 15:00 UTC.
  expect(yahooMacroRows(payload, brent, Date.parse("2026-03-06T15:00:00Z"))).toEqual([{ date: "2026-03-02", value: 70.5 }, { date: "2026-03-05", value: 71.25 }]);
  expect(yahooMacroRows(payload, brent, Date.parse("2026-03-07T15:00:00Z")).at(-1)).toEqual({ date: "2026-03-06", value: 72 });
  expect(() => yahooMacroRows(yahoo("CL=F", "USD", [], []), brent, Date.now())).toThrow("another symbol");
  expect(() => yahooMacroRows(yahoo("BZ=F", "EUR", [], []), brent, Date.now())).toThrow("another currency");
  expect(() => yahooMacroRows(yahoo("TTF=F", "USD", [], []), gas, Date.now())).toThrow("another currency");
  expect(yahooMacroRows(yahoo("TTF=F", "EUR", [Date.parse("2026-03-02T07:00:00Z") / 1000], [31.4], "Europe/Amsterdam"), gas, Date.parse("2026-03-03T07:00:00Z"))).toEqual([{ date: "2026-03-02", value: 31.4 }]);
  expect(() => yahooMacroRows({ chart: { result: [] } }, brent, Date.now())).toThrow("no chart");
});

test("each reader asks its source the documented way, and no error carries a request address", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-macro-sources-"));
  try {
    const r = Bun.spawnSync({ cmd: [process.execPath, join(import.meta.dir, "fixtures", "macro-sources-probe.ts")], cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_HTTP_STATE_DIR: join(dir, "http"), DESK_HTTP_PACE_MS: "0", DESK_DATA_DIR: join(dir, "desk"), OML_DIR: join(dir, "legacy"), DESK_ENV_FILE: join(dir, "absent.env"), OWNER_ADDRESSES: "owner@private-test.invalid", FRED_API_KEY: "synthetic-macro-key" } });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
    expect(out.urls).toEqual([
      "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?format=csvdata&startPeriod=2026-02-24",
      "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?format=csvdata&startPeriod=1999-01-01",
      "https://api.statistiken.bundesbank.de/rest/data/BBSIS/D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A?format=csv&lang=en",
      "https://query1.finance.yahoo.com/v8/finance/chart/BZ%3DF?interval=1d&period1=1771891200&period2=1772809200",
      "https://query1.finance.yahoo.com/v8/finance/chart/BZ%3DF?interval=1d&period1=0&period2=1772809200",
      "fred observations DGS2 2026-02-24", "fred observations DGS2 1900-01-01", "fred observations DGS2 1900-01-01",
      "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?format=csvdata&startPeriod=1999-01-01",
      "https://query1.finance.yahoo.com/v8/finance/chart/BZ%3DF?interval=1d&period1=0&period2=1772809200",
    ]);
    expect(out.results).toEqual([
      { rows: 1 }, { rows: 1 }, { rows: 3 }, { rows: 1 }, { rows: 1 },
      { rows: 2 }, { rows: 2 }, { error: "FRED HTTP 500" },
      { error: "ECB HTTP 302." }, { error: "Yahoo request failed or its reply did not parse." },
    ]);
    expect(r.stdout.toString()).not.toContain("synthetic-macro-key");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
