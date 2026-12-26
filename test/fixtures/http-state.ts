import { readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { resetPoliteHttpForTests } from "../../src/data/polite-http";

/** Start an independent mocked scenario; never reset between steps of one scenario. */
export function resetHttpFixture() {
  // The transport guard runs before deletion and rejects the live path and aliases.
  resetPoliteHttpForTests();
  const root = process.env.DESK_HTTP_STATE_DIR;
  if (!root || !isAbsolute(root)) throw new Error("An isolated HTTP fixture directory is required.");
  for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true });
}
