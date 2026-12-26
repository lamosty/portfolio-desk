import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The configuration is read once per process, so each setting runs in its own child against a local listener.
async function run(ibkr: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "broker-off-"));
  let connections = 0;
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(socket) { connections++; socket.end(); }, data() {} } });
  try {
    mkdirSync(join(root, "desk"));
    writeFileSync(join(root, "desk/desk.config.json"), JSON.stringify({ ibkr }));
    const src = (path: string) => JSON.stringify(join(import.meta.dir, "../src/data", path));
    const script = `
      import { probeBrokerEndpoint } from ${src("broker-endpoint")};
      import { withIBKRClient } from ${src("ibkr")};
      import { openIbkrBars } from ${src("ibkr-bars")};
      const outcome = (p) => p.then(value => ({ value }), error => ({ error: error.message }));
      const result = { probe: await outcome(probeBrokerEndpoint()), client: await outcome(withIBKRClient(async () => "ran")) };
      // Only the off run opens bars: with the broker on, the listener is no gateway and the handshake would hang.
      if (${JSON.stringify(ibkr.enabled === false)}) result.bars = await outcome(openIbkrBars());
      console.log(JSON.stringify(result));
      process.exit(0);`;
    const p = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!,
        DESK_DATA_DIR: join(root, "desk"), OML_DIR: join(root, "absent"), IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: String(listener.port) } });
    const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
    if (await p.exited) throw new Error(err);
    return { ...JSON.parse(out), connections };
  } finally { listener.stop(true); rmSync(root, { recursive: true, force: true }); }
}

test("a broker turned off in the configuration is refused without opening a socket", async () => {
  expect(await run({ enabled: false, timeoutMs: 200 })).toEqual({ probe: { value: { status: "refused", code: "OFF" } },
    client: { error: "broker is turned off in the configuration" }, bars: { error: "broker is turned off in the configuration" }, connections: 0 });
  const on = await run({ timeoutMs: 200 });
  expect(on.probe).toEqual({ value: { status: "connected" } }); expect(on.connections).toBeGreaterThan(0);
});
