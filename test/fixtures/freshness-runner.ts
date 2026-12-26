import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export async function freshnessProbe(fixture: string, mode: string) {
  const root = mkdtempSync(join(tmpdir(), `${fixture}-`));
  const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, `${fixture}.ts`), root, mode], {
    cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, DESK_ENV_FILE: join(root, "absent.env"), DESK_DATA_DIR: root, OML_DIR: join(root, "sources") },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(`Fixture ${fixture}/${mode} failed before assertions: ${stderr}`);
  return JSON.parse(stdout);
}
