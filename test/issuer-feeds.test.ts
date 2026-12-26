import { expect, test } from "bun:test";
import { companyEventsFor, type CompanyEventsReader } from "../src/data/company-events";
import { issuerCoverage } from "../src/data/news";
import { issuerHeadlines, issuerReleases, resultsIrEntries } from "../src/results-ir";

const sources = { FICX: { url: "https://investor.ficx.example/rss/pressrelease.aspx", format: "rss" as const, releasePath: "/news/news-details/" } };
const item = (title: string, link: string, date: string) => `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate></item>`;
const feed = `<rss><channel><title>Fictex</title>
  ${item("Fictex Announces Pricing of Offering of Convertible Senior Notes", "http://investor.ficx.example/news/news-details/2026/notes/default.aspx", "Wed, 09 Dec 2026 21:30:00 -0500")}
  ${item("Fictex Reports Third Quarter 2026 Financial Results", "https://investor.ficx.example/news/news-details/2026/q3/default.aspx", "Tue, 03 Nov 2026 16:05:00 -0500")}
  ${item("Fictex on a partner site", "https://elsewhere.example/news/news-details/2026/x/default.aspx", "Tue, 08 Dec 2026 08:00:00 -0500")}
  ${item("Fictex undated note", "https://investor.ficx.example/news/news-details/2026/undated/default.aspx", "")}
</channel></rss>`;

test("issuer releases keep every release on the issuer's path, upgrade its own http links, and the results filter still narrows", () => {
  const all = issuerReleases("FICX", feed, sources);
  expect(all.map(e => e.link)).toEqual([
    "https://investor.ficx.example/news/news-details/2026/notes/default.aspx",
    "https://investor.ficx.example/news/news-details/2026/q3/default.aspx",
    "https://investor.ficx.example/news/news-details/2026/undated/default.aspx",
  ]);
  expect(resultsIrEntries("FICX", feed, sources).map(e => e.headline)).toEqual(["Fictex Reports Third Quarter 2026 Financial Results"]);
  expect(issuerReleases("NIMB", feed, sources)).toEqual([]);
});

test("headlines are dated by New York day, undated ones drop, and an unreviewed name reads nothing", async () => {
  const signal = new AbortController().signal, reads: string[] = [];
  const read = async (url: string) => { reads.push(url); return feed; };
  const h = await issuerHeadlines("FICX", signal, sources, read);
  expect(h.map(x => [x.date, x.title])).toEqual([
    ["2026-12-09", "Fictex Announces Pricing of Offering of Convertible Senior Notes"],
    ["2026-11-03", "Fictex Reports Third Quarter 2026 Financial Results"],
  ]);
  expect(await issuerHeadlines("NIMB", signal, sources, read)).toEqual([]);
  expect(reads).toEqual([sources.FICX.url]);
});

test("the company-event scan takes feed headlines, and a failing feed costs only its headlines", async () => {
  const base: CompanyEventsReader = {
    company: async () => ({ cik: "0000000001", name: "FICTEX CORP" }), filings: async () => [], document: async () => "",
    headlines: symbol => issuerHeadlines(symbol, new AbortController().signal, sources, async () => feed),
  };
  const found = await companyEventsFor("FICX", "2026-12-15", base);
  expect(found.map(e => [e.kind, e.date, e.dateStated, e.status])).toEqual([["convertible", "2026-12-09", false, "issuer feed"]]);
  const errors: string[] = [];
  expect(await companyEventsFor("FICX", "2026-12-15", { ...base, headlines: async () => { throw new Error("IR listing unavailable."); } }, undefined, errors)).toEqual([]);
  expect(errors).toEqual(["FICX issuer feed: IR listing unavailable."]);
});

test("news reads reviewed RSS feeds, leaves HTML listings to the results watch, and never lists funds or bitcoin as unreviewed", () => {
  const reviewed = { FICX: { format: "rss" }, NIMB: { format: "html" } };
  expect(issuerCoverage(["FICX", "NIMB", "ZZZQ", "FUNDX", "BTC"], reviewed, s => s === "FUNDX")).toEqual({
    rss: ["FICX"], listingOnly: ["NIMB"], unreviewed: ["ZZZQ"],
  });
});
