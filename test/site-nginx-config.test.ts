import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// nginx is optional for loopback-only installations; validate with the real parser when installed.
const nginx = Bun.which("nginx");
test.skipIf(!nginx)("documented nginx auth limits pass nginx syntax validation without starting a proxy", () => {
  if (!nginx) throw new Error("nginx is required for the documented reverse-proxy syntax check.");
  const doc = readFileSync(join(import.meta.dir, "../docs/site.md"), "utf8");
  const snippets = [...doc.matchAll(/```nginx\n([\s\S]*?)\n```/g)].map(m => m[1]);
  expect(snippets.length).toBe(2);
  const dir = mkdtempSync(join(tmpdir(), "desk-nginx-syntax-"));
  try {
    const config = `pid ${dir}/nginx.pid;\nerror_log stderr;\nevents {}\nhttp {\naccess_log off;\n${snippets[0]}\nserver {\nlisten 127.0.0.1:8443;\nserver_name desk.example.org;\n${snippets[1]}\n}\n}\n`;
    writeFileSync(join(dir, "nginx.conf"), config);
    const result = Bun.spawnSync([nginx, "-t", "-e", "stderr", "-p", dir + "/", "-c", join(dir, "nginx.conf")], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error("Documented nginx auth-limit syntax failed validation.");
    expect(result.exitCode).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
