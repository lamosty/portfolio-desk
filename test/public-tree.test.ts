import { expect, test } from "bun:test";
import { lstatSync, readdirSync } from "node:fs";
import { scanCommitMessages, scanFiles, privateDataDir, privatePatternsPath, type Finding } from "../src/leak-check";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const options = { patternsFile: privatePatternsPath(), dataDir: privateDataDir() };
const report = (findings: Finding[]) => { if (findings.length) console.error(findings.map(f => `${f.path}:${f.line} ${f.rule}`).join("\n")); };

// An exported tree has no repository; then every file in it is the candidate for publication.
function listFiles(prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

// Untracked files that are not ignored are checked too: in this shared checkout they are the next commit.
test("every tracked or committable file is safe to publish", () => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
  const present = (file: string) => { try { lstatSync(join(root, file)); return true; } catch { return false; } };
  // A tracked file deleted in the working tree has nothing left to publish.
  const files = listed.exitCode === 0 ? [...new Set(listed.stdout.toString().split("\0").filter(Boolean))].filter(present) : listFiles();
  const findings = scanFiles(root, files, options);
  report(findings);
  expect(findings.length, "Public tree leak findings (locations and rules above)").toBe(0);
});

test("commit messages are safe to publish", () => {
  const findings = scanCommitMessages(root, options);
  report(findings);
  expect(findings.length, "Commit message leak findings (commits and rules above)").toBe(0);
});
