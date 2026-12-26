import { resetHttpFixture } from "./fixtures/http-state";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const cwd = join(import.meta.dir, "..");
function probe(role: string) {
  resetHttpFixture();
  const dir = mkdtempSync(join(tmpdir(), "desk-filing-text-"));
  try {
    const p = Bun.spawnSync({ cmd: ["bun", "test/fixtures/filing-text-probe.ts", role], cwd,
      env: { ...process.env, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env"), OML_DIR: join(dir, "absent"), TMPDIR: dir, SEC_USER_AGENT: role.startsWith("unset") ? "" : "synthetic-test contact@example.test" } });
    expect(p.exitCode).toBe(0);
    return JSON.parse(p.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("specific foreign filing reads its primary document, EX-99 release and presentation through the public reader, with immutable cache reads", () => {
  const r = probe("normal");
  expect(r.first.symbol).toBe("SYNTH");
  expect(r.first.form).toBe("6-K");
  expect(r.first.source).toBe("https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/main.htm");
  expect(r.first.maxCharsPerDocument).toBe(12000);
  expect(r.first.creditsUsed).toBe(0);
  expect(r.first.documents.map((d: any) => [d.role, d.type, d.description])).toEqual([
    ["main", "6-K", "Primary filing"], ["exhibit", "EX-99.1", "Exhibit 99.1"], ["exhibit", "EX-99.2", "Investor presentation"],
  ]);
  expect(r.first.documents[0].text).toBe("Synthetic Company\n\nReport of Foreign Private Issuer\n\nOn October 2, 2026, the company issued a release. See Exhibit 99.1.\n\nShares: 1,250; rate: 3%; signed by A & B.\n\nMetric | 2026 | 2025\n\nRevenue | $125 | $100\n\nNet income | | $20");
  expect(r.first.documents[1].text).toBe("Synthetic Company reports results\n\nLondon — October 2, 2026\n\nMetric | Value\n\nRevenue | $125 million\n\nGrowth of 25%.");
  expect(r.first.documents.map((d: any) => d.truncated)).toEqual([false, false, false]);
  expect(r.count).toBe(6);
  expect(r.calls.length).toBe(6);
  expect(r.cached).toEqual(r.first);
});
test("each document states its exact character limit, original length and truncation", () => {
  const r = probe("truncated");
  const release = r.first.documents[1];
  expect(release.text).toBe("X".repeat(500));
  expect([release.characters, release.returnedCharacters, release.truncated]).toEqual([520, 500, true]);
  expect(release.note).toBe("Cut to 500 of 520 characters; read the source for the remaining text.");
  expect(r.first.documents[0].truncated).toBe(false);
});
test("filing identity and length validation reject invalid requests before document fetches", () => {
  const r = probe("invalid");
  expect(r.errors).toEqual(["A hyphenated SEC accession number is required", "maxChars must be an integer from 500 to 50000 (per document)", "maxChars must be an integer from 500 to 50000 (per document)", "A single company symbol is required", "No Form 8-K or 6-K with accession 0900000001-26-000002 found for SYNTH"]);
  expect(r.calls.length).toBe(3);
});
test("unreadable index, mismatched primary document and external exhibit cannot imply complete filing coverage", () => {
  expect(probe("bad-index").error).toBe("SEC document index could not be read; exhibit coverage is unknown");
  expect(probe("missing-main").error).toBe("SEC document index does not identify the requested primary filing");
  expect(probe("outside").error).toBe("SEC index document is outside this filing or is not a text document");
});
test("SEC denials and rate limits are surfaced once, without retries or bypass providers", () => {
  for (const [role, status] of [["denied", 403], ["rate-limited", 429]] as const) {
    const r = probe(role);
    expect(r.error).toBe(`SEC EDGAR ${status} for https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/0900000001-26-000001-index.html`);
    expect(r.calls.length).toBe(3);
  }
});
const noContact = expect.stringMatching(/^SEC EDGAR: no request was sent, because SEC_USER_AGENT holds no usable contact\./);
test("absent private identification sends the SEC nothing, records no pause and names the missing setting on every path", () => {
  const r = probe("unset");
  expect(r.errors).toEqual([noContact, noContact, noContact]);
  expect(r.secCalls).toEqual([]);
  expect(r.paused).toBe(false);
  expect(r.secCoverage.map((c: any) => [c.source, c.status])).toEqual([["SEC EDGAR", "error"]]);
  expect(r.secCoverage[0].entries).toBeUndefined();
});

test("an accession found by news can refresh stale submissions once before reading its documents", () => {
  const r = probe("stale-submissions");
  expect(r.first.form).toBe("6-K");
  expect(r.calls.filter((url: string) => url.includes("/submissions/")).length).toBe(2);
  expect(r.count).toBe(7);
  expect(r.calls.length).toBe(7);
  expect(r.cached).toEqual(r.first);
});

test("an empty primary document or refused exhibit fails the whole read rather than returning partial coverage", () => {
  const empty = probe("empty-document");
  expect(empty.error).toBe("SEC 6-K document has no readable text: https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/main.htm");
  expect(empty.first).toBeUndefined();
  const partial = probe("exhibit-denied");
  expect(partial.error).toBe("SEC EDGAR 429 for https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/release.htm");
  expect(partial.first).toBeUndefined();
  expect(partial.calls.length).toBe(5);
});
test("a cached-only missing accession cannot refresh the provider", () => {
  const r = probe("cached-missing");
  expect(r.error).toBe("No Form 8-K or 6-K with accession 0900000001-26-000002 found for SYNTH");
  expect(r.calls.length).toBe(2);
});

test("a filing read without a contact stops before the initial company lookup", () => {
  const r = probe("unset-lookup");
  expect(r.error).toEqual(noContact);
  expect(r.calls).toEqual([]);
});
