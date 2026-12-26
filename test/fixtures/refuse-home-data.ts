import { mock } from "bun:test";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const homeData = join(homedir(), ".oml-desk");
const guarded = { ...fs } as Record<string, unknown>;
for (const name of ["mkdirSync", "readFileSync", "writeFileSync", "openSync", "renameSync", "chmodSync", "unlinkSync", "statSync", "lstatSync", "existsSync", "readdirSync"]) {
  const original = (fs as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!;
  guarded[name] = (...args: unknown[]) => {
    for (const arg of args.slice(0, name === "renameSync" ? 2 : 1)) {
      if (typeof arg !== "string") continue;
      const path = resolve(arg);
      if (path === homeData || path.startsWith(homeData + "/")) throw new Error("Test refused an access to the home data folder.");
    }
    return original(...args);
  };
}
mock.module("node:fs", () => guarded);
