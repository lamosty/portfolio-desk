import { expect, test } from "bun:test";

test("an unmarked currency file is ignored until the site saves closes dated by the next day's open", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/currency-history-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, err: code ? err : "" }).toEqual({ code: 0, err: "" });
  const { before, dates, euro, oil, marks } = JSON.parse(out);
  expect(before).toEqual({ euro: null, oil: 9 });
  // Each bar opens and closes at 1.0, 1.1, 1.2: the euro's first day ends at the second day's open, oil keeps its own close.
  expect(euro).toEqual([[dates[0], 1.1, true], [dates[1], 1.2, true]]);
  expect(oil).toEqual([[dates[0], 1, null], [dates[1], 1.1, null]]);
  expect(marks).toEqual(["next-open", null]);
}, 30_000);
