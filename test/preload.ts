import { plugin } from "bun";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resetHttpFixture } from "./fixtures/http-state";

const canonical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
const live = canonical(join(process.env.HOME ?? homedir(), ".local", "state", "oml-desk", "http"));
const stateDir = process.env.DESK_HTTP_STATE_DIR;
// The wrapper exports this before Bun starts, including for inherited children.
// Fail before importing tests if the wrapper was bypassed or points at live state.
function guard(path: string | undefined): asserts path is string {
  if (!path || !isAbsolute(path) || canonical(path) === live) {
    console.error("Run bun run test [files] instead of bun test to isolate polite HTTP state.");
    process.exit(1);
  }
}
guard(stateDir);

// Global beforeAll runs only once in Bun. Clear before loading each test file,
// keeping the root itself so its child processes inherit that same directory.
plugin({
  name: "isolate-http-state-per-test-file",
  setup(build) {
    build.onLoad({ filter: /[._](?:test|spec)\.[cm]?[jt]sx?$/ }, ({ path, loader }) => {
      guard(stateDir);
      resetHttpFixture();
      return { contents: readFileSync(path, "utf8"), loader };
    });
  },
});
