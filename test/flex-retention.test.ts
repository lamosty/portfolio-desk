import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pending: Promise<any[]> | undefined;
function results(): Promise<any[]> {
  return pending ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-flex-retention-"));
    try {
      const child = Bun.spawn([process.execPath, "test/fixtures/flex-retention-probe.ts", dir], {
        cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(0); expect(err).toBe(""); return JSON.parse(out);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  })();
}

for (const name of ["missing-closing-tags", "mismatched-inner-close", "duplicate-attribute", "unquoted-attribute", "bare-ampersand", "invalid-character-reference", "multiple-roots", "wrong-root", "embedded-response", "missing-statements-container", "no-actual-statement", "misplaced-statement", "nested-statement", "count-mismatch", "duplicate-statements-container", "doctype", "root-ordinary-text", "container-ordinary-text", "root-cdata-text", "container-cdata-text", "root-cdata-phantom-reader"]) {
  test(`Flex rejects ${name} before changing last-good XML or metadata`, async () => {
    const r = (await results()).find(r => r.name === name);
    const kind = ["mismatched-inner-close", "invalid-character-reference", "misplaced-statement", "count-mismatch"].includes(name) ? "trades" : "account";
    expect(r.kind).toBe(kind);
    expect(r.error).toBe(`Flex ${kind}: response is not a complete XML statement; existing statements retained.`);
    expect(r.xmlRetained).toBe(true); expect(r.metadataRetained).toBe(true);
    expect(r.calls).toEqual(["SendRequest", "GetStatement"]); expect(r.waits).toEqual(kind === "trades" ? [120000] : [15000]); expect(r.tempFiles).toEqual([]);
    if (r.kind === "account") expect(r.view).toMatchObject({ asOf: "20261001", positions: [{ symbol: "AAA", quantity: 4, markPrice: 25, valueBase: 100 }], navBase: 1000 });
    else expect(r.view).toMatchObject({ coveredUntil: "2026-10-01", trades: [{ symbol: "AAA", quantity: 2, price: 50 }] });
  });
}

for (const [name, error, steps, waits] of [
  ["provider-pending", "Flex trades GetStatement: IBKR error 1019 (statement generation in progress; try a later explicit fetch); existing statements retained.", ["SendRequest", "GetStatement"], [120000]],
  ["provider-send-error", "Flex account SendRequest: IBKR error 1012; existing statements retained.", ["SendRequest"], []],
  ["provider-network-error", "Flex account GetStatement: request failed; existing statements retained.", ["SendRequest", "GetStatement"], [15000]],
  ["provider-http-error", "Flex trades GetStatement: request failed; existing statements retained.", ["SendRequest", "GetStatement"], [120000]],
] as const) test(`Flex ${name} preserves good metadata as well as XML without retries`, async () => {
  const r = (await results()).find(r => r.name === name);
  expect(r.error).toBe(error); expect(r.xmlRetained).toBe(true); expect(r.metadataRetained).toBe(true);
  expect(r.calls).toEqual([...steps]); expect(r.waits).toEqual([...waits]); expect(r.tempFiles).toEqual([]);
});

for (const name of ["valid-account", "valid-empty-holdings", "valid-trades", "valid-empty-trades", "valid-optional-sections", "valid-statement-cdata", "valid-envelope-whitespace-cdata"]) test(`Flex ${name} saves the exact valid response and dated metadata`, async () => {
  const r = (await results()).find(r => r.name === name);
  const kind = name === "valid-trades" || name === "valid-empty-trades" ? "trades" : "account";
  const missingSections = name === "valid-optional-sections" ? [] : ["Cash Transactions", "Change in NAV"];
  expect(r.error).toBeNull(); expect(r.savedExact).toBe(true);
  expect(r.result).toEqual({ kind, fetchedAt: "2026-10-03T12:00:00.000Z", missingSections });
  expect(r.metadata).toEqual({ fetchedAt: "2026-10-03T12:00:00.000Z", missingSections });
  expect(r.calls).toEqual(["SendRequest", "GetStatement"]); expect(r.waits).toEqual(kind === "trades" ? [120000] : [15000]); expect(r.tempFiles).toEqual([]);
  if (r.kind === "account") {
    expect(r.view.asOf).toBe("20261002");
    expect(r.view.positions.map((p: any) => [p.symbol, p.quantity, p.valueBase])).toEqual(name === "valid-empty-holdings" ? [] : [["AAA", 4, 100]]);
    expect(r.view.navBase).toBe(name === "valid-empty-holdings" ? 900 : 1000);
  } else {
    expect(r.view.coveredFrom).toBe("2026-09-01"); expect(r.view.coveredUntil).toBe("2026-10-02");
    expect(r.view.trades.map((t: any) => [t.symbol, t.quantity, t.price, t.realizedBase])).toEqual(name === "valid-empty-trades" ? [] : [["AAA", 2, 50, 0]]);
  }
});
