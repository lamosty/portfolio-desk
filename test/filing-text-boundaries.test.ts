import { resetHttpFixture } from "./fixtures/http-state";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
function probe(role: string, location = "main") {
  resetHttpFixture();
  const dir = mkdtempSync(join(tmpdir(), "desk-filing-boundary-"));
  try {
    const child = Bun.spawnSync({ cmd: ["bun", "test/fixtures/filing-text-boundary-probe.ts", role, location], cwd: join(import.meta.dir, ".."),
      env: { ...process.env, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env"), OML_DIR: join(dir, "absent"), TMPDIR: dir, SEC_USER_AGENT: "synthetic-test contact@example.test" } });
    expect(child.exitCode).toBe(0);
    return JSON.parse(child.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
for (const [location, file] of [["index", "0900000001-26-000001-index.html"], ["main", "main.htm"], ["exhibit", "release.htm"]]) {
  const error = `SEC EDGAR refusal page for https://www.sec.gov/Archives/edgar/data/900000001/090000000126000001/${file}: request rate limit reached`;
  test(`HTTP-200 ${location} refusal leaves no immutable cache and pauses the next read`, () => {
    const r = probe("block", location);
    expect(r.first).toEqual({ success: false, error: "Outside source paused: www.sec.gov (200; block page)." });
    expect(r.cachedAfterFailure).toBe(false);
    expect(r.paused).toEqual({ success: false, error: "Outside source paused: www.sec.gov (0; refused earlier in this run)." });
    expect(r.cachedAfterPause).toBe(false);
    expect(r.calls.length).toBe(r.callsAfterFailure);
    expect(r.cooldown).toMatchObject({ status: 200, reason: "block page" });
    expect(r.cooldown.until).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });
  test(`cached ${location} refusal is rejected read-only, invalidated on an ordinary read, and then recovers`, () => {
    const r = probe("poison", location);
    expect(r.cachedOnly).toEqual({ success: false, error });
    expect(r.preservedForCachedOnly).toBe(true);
    expect(r.first).toEqual({ success: false, error });
    expect(r.cachedAfterFailure).toBe(false);
    expect(r.count).toBe(5);
    expect(r.recovered).toEqual({ success: true, complete: true });
    expect(r.calls.length).toBe(6);
  });
}
test("absent private identification never reaches an HTTP-200 refusal, so SEC is not paused", () => {
  const r = probe("block-unset");
  expect(r.first.error).toContain("no request was sent, because SEC_USER_AGENT holds no usable contact");
  expect(r.paused).toEqual(r.first);
  expect(r.calls).toEqual([]);
  expect(r.cooldown).toBeNull();
});
test("a legitimate filing can quote SEC refusal phrases without being rejected", () => {
  const r = probe("control");
  expect(r.result.documents[0].text).toBe('Synthetic filing\n\nThe incident report quoted "Request Rate Threshold Exceeded" and "Your request originates from an undeclared automated tool".');
  expect(r.result.documents.map((d: any) => d.type)).toEqual(["6-K", "EX-99.1"]);
  expect(r.result.coverage.complete).toBe(true);
});
test("sixty exhibits hit the total text limit with explicit omissions and a named release before presentations", () => {
  const r = probe("many-characters");
  expect(r.result.coverage).toEqual({ eligibleDocuments: 61, returnedDocuments: 3, omittedDocuments: 58, truncatedDocuments: 1, returnedTextCharacters: 100000, metadataTruncated: false, complete: false });
  expect(r.result.documents.map((d: any) => [d.source.split("/").at(-1), d.returnedCharacters])).toEqual([["main.htm", 16], ["ex60.htm", 50000], ["ex1.htm", 49984]]);
  expect(r.result.documents[2].truncationReason).toBe("total_text_limit");
  expect(r.calls.length).toBe(6);
  expect(r.bytes).toBeLessThanOrEqual(200000);
});
test("small per-document requests stop at six documents and do not fetch the other fifty-five", () => {
  const r = probe("many-documents");
  expect(r.result.coverage).toEqual({ eligibleDocuments: 61, returnedDocuments: 6, omittedDocuments: 55, truncatedDocuments: 5, returnedTextCharacters: 2516, metadataTruncated: false, complete: false });
  expect(r.calls.length).toBe(9);
  expect(r.bytes).toBeLessThanOrEqual(200000);
});
for (const role of ["many-unicode", "many-escaped"]) test(`${role} fits the actual serialized byte budget, including JSON escaping`, () => {
  const r = probe(role);
  expect(r.result.limits.outputBytes).toBe(200000);
  expect(r.bytes).toBeLessThanOrEqual(200000);
  expect(r.bytes).toBeGreaterThanOrEqual(199990);
  expect(r.result.coverage.complete).toBe(false);
  expect(r.result.coverage.truncatedDocuments).toBe(1);
  expect(r.result.documents.at(-1).truncationReason).toBe("output_byte_limit");
  expect(r.calls.length).toBeLessThanOrEqual(9);
});
test("oversized company and exhibit metadata is bounded and explicitly marked incomplete", () => {
  const r = probe("metadata");
  expect(r.result.company).toBe("A".repeat(200));
  expect(r.result.documents[1].type.length).toBe(40);
  expect(r.result.documents[1].description.length).toBe(500);
  expect(r.result.documents[1].metadataTruncated).toBe(true);
  expect(r.result.coverage).toEqual({ eligibleDocuments: 2, returnedDocuments: 2, omittedDocuments: 0, truncatedDocuments: 0, returnedTextCharacters: 34, metadataTruncated: true, complete: false });
  expect(r.calls.length).toBe(5);
  expect(r.bytes).toBeLessThanOrEqual(200000);
});
