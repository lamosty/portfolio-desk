import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";
for (const scenario of ["idle", "live-port", "listener"] as const) test(`isolated orders entry point: ${scenario}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "order-entry-"));
  try {
    if (scenario === "live-port") writeFileSync(join(root, "desk.config.json"), JSON.stringify({ orders: { connection: { account: "DU" + "000000", port: 4001 } } }));
    const child = Bun.spawn([process.execPath, scenario === "listener" ? "test/fixtures/orders-listener.ts" : "scripts/orders.ts", ...(scenario === "listener" ? [] : [scenario === "idle" ? "tick" : "check"])], {
      cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: root, DESK_TELEGRAM_CHAT_ID: "7" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (scenario === "listener") { expect(code).toBe(0); expect(err).toBe(""); expect(JSON.parse(out)).toEqual({ sent: 2, agent: 0, state: "armed", pending: 0 }); }
    else if (scenario === "idle") { expect(code).toBe(0); expect(err).toBe(""); expect(out).toBe(""); }
    else { expect(code).toBe(1); expect(out).toBe(""); expect(err).toContain("missing or refused"); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
