import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const fictionalCoplora = {
  url: "https://board.example.org", host: "example-host", folder: "example-project",
  entry: "/fictional/adapter/client.ts", keyFile: "/fictional/adapter/unopened.key",
};

/** Restore overrides after each test so other test files keep their own settings. */
export function useFictionalCoplora() {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = {};
    for (const [key, value] of Object.entries(fictionalCoplora)) {
      const env = `DESK_COPLORA_${key.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`;
      saved[env] = process.env[env]; process.env[env] = value;
    }
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

/** Subprocesses get a private fixture config, never the installation's config. */
export function writeFictionalCoploraConfig(dataDir: string, entry: string) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ coplora: { ...fictionalCoplora, entry, keyFile: join(dataDir, "unopened.key") } }));
}
