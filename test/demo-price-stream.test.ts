import { expect, test } from "bun:test";
import { realpathSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("demo price subscribers receive synthetic labels rather than live provider claims", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "synthetic-price-stream-")));
  const script = `
    globalThis.fetch = () => { throw Error('Unexpected provider request'); };
    const { generateDemoData } = await import('./scripts/demo-data');
    generateDemoData(${JSON.stringify(join(root, "demo"))});
    process.env.DESK_DEMO = '1';
    const { createSitePrices } = await import('./src/web/prices');
    const prices = createSitePrices(async () => ({holdings: []}), () => ({}));
    const rows = await new Promise(resolve => prices.subscribe(resolve));
    prices.close(); console.log(JSON.stringify(rows));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { PATH: process.env.PATH!, HOME: root, TMPDIR: process.env.TMPDIR!, DESK_HTTP_STATE_DIR: root, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(err).toBe(""); expect(code).toBe(0);
  const rows = JSON.parse(out);
  expect(rows.length).toBeGreaterThan(0);
  expect([...new Set(rows.map((row: any) => row.source))]).toEqual(["Synthetic"]);
  expect([...new Set(rows.map((row: any) => row.label))]).toEqual(["Synthetic"]);
});
