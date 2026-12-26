import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("saved band state reaches full/compact desk views and the first page without private cash amounts", async () => {
  const root = mkdtempSync(join(tmpdir(), "btc-band-view-"));
  try {
    const child = Bun.spawn([process.execPath, "test/fixtures/btc-band-view-probe.ts", join(root, "data")], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root }, stdout: "pipe", stderr: "pipe" });
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(error).toBe(""); expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ lines: 4, fitDate: "Sunday 18 October", cash: 2, currentPrice: 65000, against: "7.1% below the 25th line",
      boundedPreserves: true, fullPreserves: true, noMoneyFields: true, missingValuation: null, wrongCurrency: null, rendered: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
