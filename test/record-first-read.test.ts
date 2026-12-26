import { expect, test } from "bun:test";
import { join } from "node:path";

async function probe(mode = "record") {
  const child = Bun.spawn([process.execPath, "test/fixtures/whats-new-summary-probe.ts", mode], {
    cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH! }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  return JSON.parse(out);
}

test("the first read keeps graded and open record lines in kind and horizon order in every form", async () => {
  const { compact, detail, regular, peek, tight, expected, allLines, network, withoutRecordTarget } = await probe();
  expect(expected.map((row: { matured: number; open: number }) => [row.matured, row.open]))
    .toEqual([[1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [0, 1], [1, 0], [1, 0]]);
  const lines = expected.map((row: { line: string }) => row.line);
  for (const page of [compact, detail, regular, peek, tight]) {
    expect(page.recordByKind).toEqual({
      how: "A call states the line for its kind and horizon; a kind and horizon not listed has no graded calls yet, so its record counts as a coin flip.", lines,
    });
    for (const line of allLines) expect(page.recordByKind.lines).not.toContain(line);
    expect(page.recordByKind.lines.some((line: string) => line.startsWith("Hedge calls"))).toBe(false);
    expect(page.recordByKind.lines.some((line: string) => line.startsWith("Sell and trim calls, weeks:"))).toBe(false);
  }
  expect(tight.projection.targetBytes).toBe(0);
  expect(tight.projection.overTarget).toBe(true);
  expect(tight.projection.lists["recordByKind.lines"]).toBeUndefined();
  expect(compact.projection.targetBytes - withoutRecordTarget).toBe(Buffer.byteLength(JSON.stringify(detail.recordByKind)));
  expect(network).toBe(0);
});

test("no graded or open calls leaves an empty record with the coin flip instruction", async () => {
  const { compact, detail, peek, tight } = await probe("record-empty");
  for (const page of [compact, detail, peek, tight]) {
    expect(page.recordByKind.lines).toEqual([]);
    expect(page.recordByKind.how).toContain("its record counts as a coin flip");
  }
});

test("a failed saved record read costs only the record in every first-read form", async () => {
  const { compact, detail, regular, peek, tight, owner, network } = await probe("record-failure");
  for (const page of [compact, detail, regular, peek, tight]) {
    expect(page.recordByKind).toEqual({ unavailable: "The record by kind of call could not be read from saved data." });
    expect(page.ownerContext).toBe(owner);
    expect(page.warningSigns).toEqual({ on: [] });
    expect(page.ladder).toBeDefined();
    expect(page.stateProjection.meta).toMatchObject({ v: 2, builtAt: "2026-10-01T15:00:00.000Z" });
    expect(page.account).toBe("unavailable");
  }
  expect(network).toBe(0);
});
