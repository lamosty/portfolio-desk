import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishSnapshot, SnapshotLeaks, type SnapshotOptions } from "../scripts/publish-snapshot";

const dirs: string[] = [];
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture Author", GIT_AUTHOR_EMAIL: "author@example.org",
  GIT_COMMITTER_NAME: "Fixture Author", GIT_COMMITTER_EMAIL: "author@example.org" };
function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-snapshot-test-")); dirs.push(root);
  const source = join(root, "source"), out = join(root, "public"), dataDir = join(root, "data");
  mkdirSync(source); mkdirSync(dataDir); git(source, "init", "-b", "main");
  writeFileSync(join(source, "README.md"), "Public example.\n");
  git(source, "add", "README.md"); git(source, "commit", "--no-gpg-sign", "-m", "Private history must stay private");
  const options: SnapshotOptions = { sourceRoot: source, out, dataDir, patternsFile: join(dataDir, "absent-patterns.txt"),
    author: "Public Maintainer <maintainer@example.org>", message: "Public snapshot" };
  return { root, source, out, dataDir, options };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("planted generic and private leaks, including commit messages and names, are refused before output exists", () => {
  for (const mode of ["generic", "private", "message", "path"]) {
    const f = fixture(), options = { ...f.options };
    if (mode === "generic") writeFileSync(join(f.source, "leak"), "ghp_" + "a".repeat(36));
    else {
      options.patternsFile = join(f.dataDir, "patterns.txt"); writeFileSync(options.patternsFile, "Distinctive Fixture Name\n");
      if (mode === "private") writeFileSync(join(f.source, "leak"), "DISTINCTIVE FIXTURE NAME");
      if (mode === "message") options.message = "Snapshot for Distinctive Fixture Name";
      if (mode === "path") writeFileSync(join(f.source, "Distinctive Fixture Name.txt"), "public content");
    }
    git(f.source, "add", "."); git(f.source, "commit", "--allow-empty", "--no-gpg-sign", "-m", "Fixture change");
    try { publishSnapshot(options); throw new Error("Expected refusal"); }
    catch (e) {
      expect(e).toBeInstanceOf(SnapshotLeaks);
      const error = e as SnapshotLeaks;
      expect(error.findings).toHaveLength(1);
      expect(Object.keys(error.findings[0]!).sort()).toEqual(["line", "path", "rule"]);
      expect(JSON.stringify(error.findings)).not.toContain("Distinctive Fixture Name");
    }
    expect(existsSync(f.out)).toBe(false);
    expect(existsSync(join(f.dataDir, "private", "publish-log.jsonl"))).toBe(false);
  }
});

test("clean export makes exactly one public commit with both identities, no remote and a private log", () => {
  const f = fixture();
  git(f.source, "remote", "add", "origin", "https://git.example.org/private.git");
  writeFileSync(join(f.source, "README.md"), "Public example, updated.\n");
  git(f.source, "add", "."); git(f.source, "commit", "--no-gpg-sign", "-m", "Another private commit");
  const result = publishSnapshot(f.options);
  expect(result.files).toEqual({ added: 1, changed: 0, removed: 0 });
  expect(result.exportedFiles).toBe(1);
  expect(git(f.out, "rev-list", "--count", "HEAD")).toBe("1");
  expect(git(f.out, "log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B")).toBe(
    "Public Maintainer <maintainer@example.org>\nPublic Maintainer <maintainer@example.org>\nPublic snapshot");
  expect(git(f.out, "remote")).toBe("");
  expect(readFileSync(join(f.out, ".git", "config"), "utf8")).not.toContain("[user]");
  const log = JSON.parse(readFileSync(join(f.dataDir, "private", "publish-log.jsonl"), "utf8"));
  expect(log).toMatchObject({ privateCommit: git(f.source, "rev-parse", "HEAD"), publicCommit: result.publicCommit, files: result.files });
  const again = publishSnapshot(f.options);
  expect(again.unchanged).toBe(true);
  expect(git(f.out, "rev-list", "--count", "HEAD")).toBe("1");
  expect(readFileSync(join(f.dataDir, "private", "publish-log.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
});

test("untracked and ignored source files never ship, while archived ignored files stay tracked", () => {
  const f = fixture();
  writeFileSync(join(f.source, "private-untracked"), "ghp_" + "b".repeat(36));
  writeFileSync(join(f.source, ".gitignore"), "node_modules/\n.desk-runtime/\ntracked-example\n");
  for (const name of ["node_modules", ".desk-runtime"]) {
    mkdirSync(join(f.source, name)); writeFileSync(join(f.source, name, "private-file"), "untracked private data");
  }
  writeFileSync(join(f.source, "tracked-example"), "Explicitly tracked public fixture");
  git(f.source, "add", ".gitignore"); git(f.source, "add", "--force", "tracked-example");
  git(f.source, "commit", "--no-gpg-sign", "-m", "Tracked examples");
  publishSnapshot(f.options);
  expect(git(f.out, "ls-files").split("\n")).toEqual([".gitignore", "README.md", "tracked-example"]);
  for (const name of ["private-untracked", "node_modules", ".desk-runtime"]) expect(existsSync(join(f.out, name))).toBe(false);
});

test("explicit commit and dry run use only the chosen tracked tree and make no destination or log", () => {
  const f = fixture(), commit = git(f.source, "rev-parse", "HEAD");
  writeFileSync(join(f.source, "README.md"), "ghp_" + "c".repeat(36));
  git(f.source, "add", "."); git(f.source, "commit", "--no-gpg-sign", "-m", "Later leak");
  const result = publishSnapshot({ ...f.options, commit, dryRun: true });
  expect(result).toMatchObject({ privateCommit: commit, dryRun: true, exportedFiles: 1 });
  expect(existsSync(f.out)).toBe(false);
  expect(existsSync(join(f.dataDir, "private"))).toBe(false);
});

test("subsequent snapshot counts additions, changes and removals and replaces the old public tree", () => {
  const f = fixture(); writeFileSync(join(f.source, "old"), "old");
  git(f.source, "add", "."); git(f.source, "commit", "--no-gpg-sign", "-m", "Old file");
  publishSnapshot(f.options);
  const hook = join(f.out, ".git", "hooks", "post-commit");
  writeFileSync(hook, "#!/bin/sh\nprintf 'unexpected hook' > hook-ran\n"); chmodSync(hook, 0o700);
  rmSync(join(f.source, "old")); writeFileSync(join(f.source, "new"), "new"); writeFileSync(join(f.source, "README.md"), "Changed");
  git(f.source, "add", "--all"); git(f.source, "commit", "--no-gpg-sign", "-m", "Change files");
  expect(publishSnapshot(f.options).files).toEqual({ added: 1, changed: 1, removed: 1 });
  expect(git(f.out, "rev-list", "--count", "HEAD")).toBe("2");
  expect(existsSync(join(f.out, "old"))).toBe(false);
  expect(existsSync(join(f.out, "hook-ran"))).toBe(false);
});

test("private defaults work; missing arguments and overlapping or unrelated output directories fail clearly", () => {
  const f = fixture();
  mkdirSync(join(f.dataDir, "private"));
  writeFileSync(join(f.dataDir, "private", "publish.json"), JSON.stringify({ dir: f.out, author: f.options.author }));
  expect(publishSnapshot({ ...f.options, out: undefined, author: undefined, dryRun: true }).dryRun).toBe(true);
  rmSync(join(f.dataDir, "private", "publish.json"));
  expect(() => publishSnapshot({ ...f.options, out: undefined })).toThrow("Set --out");
  expect(() => publishSnapshot({ ...f.options, author: undefined })).toThrow("Set --author");
  for (const out of [f.source, join(f.source, "public"), f.root]) expect(() => publishSnapshot({ ...f.options, out, dryRun: true })).toThrow("outside this checkout");
  const link = join(f.root, "source-link"); symlinkSync(f.source, link);
  expect(() => publishSnapshot({ ...f.options, out: join(link, "public") })).toThrow("outside this checkout");
  mkdirSync(f.out); writeFileSync(join(f.out, "unrelated"), "preserve me");
  expect(() => publishSnapshot(f.options)).toThrow("Refusing a nonempty output");
  expect(readFileSync(join(f.out, "unrelated"), "utf8")).toBe("preserve me");
});
