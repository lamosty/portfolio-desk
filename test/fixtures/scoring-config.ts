import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownTermsSources } from "./own-terms";

/** Explicit synthetic benchmark, independent of public defaults and the owner's private settings. */
export function writeScoringConfig(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ownTermsSources, timeZone: "Europe/Berlin", benchmark: "SPY", ibkr: { timeoutMs: 25 } }));
}

// Pure grading tests still consult config() for their benchmark. Isolate that process too.
const dir = mkdtempSync(join(tmpdir(), "desk-scoring-config-"));
writeScoringConfig(dir);
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
