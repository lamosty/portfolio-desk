import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";

test("routed replies reach validation without loading optional web modules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-reply-startup-"));
  try {
    const data = join(dir, "data"), context = join(dir, "context.json"), probe = join(dir, "probe.ts");
    mkdirSync(data);
    writeFileSync(context, JSON.stringify({ kind: "invalid-synthetic-route" }));
    writeFileSync(probe, `
      Bun.plugin({ name: "reject-optional-web-runtime", setup(build) {
        build.onLoad({ filter: /src\\/web\\/(?:ask-store|site-auth)\\.ts$/ }, () => {
          throw new Error("Optional web module loaded by routed job.");
        });
      }});
      const { runJobReply } = await import(${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))});
      try {
        await runJobReply(${JSON.stringify(context)}, new AbortController().signal, 5);
        throw new Error("Invalid route was accepted.");
      } catch (error) {
        if (error.message !== "Invalid routed context.") throw error;
      }
      // Prove the loader guard is active, rather than silently matching nothing.
      for (const path of ${JSON.stringify([join(ROOT, "src/web/ask-store.ts"), join(ROOT, "src/web/site-auth.ts")])}) {
        try { await import(path); throw new Error("Loader guard did not run."); }
        catch (error) {
          if (!String(error).includes("Optional web module loaded by routed job.")) throw error;
        }
      }
      console.log("route validation reached without optional web runtime");
    `);
    const child = Bun.spawn([process.execPath, probe], {
      cwd: ROOT,
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, HOME: dir, PATH: "/usr/bin:/bin", DESK_DATA_DIR: data, OML_DIR: join(dir, "legacy") },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe("route validation reached without optional web runtime");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
