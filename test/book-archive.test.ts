import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), "desk-book-archive-"));
  dirs.push(dir);
  return dir;
}

function makeWritableRecursive(p: string) {
  if (!existsSync(p)) return;
  try { chmodSync(p, 0o700); } catch { /* ignore */ }
  const { readdirSync, lstatSync } = require("node:fs") as typeof import("node:fs");
  const st = lstatSync(p);
  if (st.isDirectory()) {
    for (const e of readdirSync(p)) makeWritableRecursive(join(p, e));
  }
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    makeWritableRecursive(d);
    rmSync(d, { recursive: true, force: true });
  }
});

// The scripts take the data folder from config: DESK_DATA_DIR when given, else HOME/.oml-desk here.
// An inherited DESK_DATA_DIR from the test process must not steer them.
function runScript(script: string, args: string[], home: string, dataDir?: string) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, DESK_DATA_DIR: dataDir };
  delete env.OML_DIR;
  if (!dataDir) delete env.DESK_DATA_DIR;
  return spawnSync(process.execPath, [script, ...args], {
    cwd: REPO,
    encoding: "utf8",
    env: { TMPDIR: process.env.TMPDIR!, ...env as NodeJS.ProcessEnv },
  });
}

function seedInventedBook(home: string, dataDir = join(home, ".oml-desk")) {
  const book = join(dataDir, "book");
  mkdirSync(join(book, "names"), { recursive: true });
  mkdirSync(join(book, "out"), { recursive: true });
  writeFileSync(join(book, "portfolio.md"), "---\ntitle: Synthetic\nupdated: 2027-03-07\nstatus: current\nsources: []\n---\n## Now\nBody.\n", "utf8");
  writeFileSync(join(book, "weekly.md"), "---\ntitle: This week\nupdated: 2027-03-07\nstatus: current\nsources: []\n---\n## Now\nWeekly.\n", "utf8");
  writeFileSync(join(book, "now.md"), "Generated 2027-03-07T06:55:00Z from account reading 2027-03-07T06:50:00Z; edits are overwritten.\n", "utf8");
  writeFileSync(join(book, "now.inputs.json"), "{\"generatedAt\":\"2027-03-07T06:55:00Z\"}\n", "utf8");
  writeFileSync(join(book, "portfolio.md.bak-2027-02-01"), "Backup text\n", "utf8");
  writeFileSync(join(book, "names", "FICX.md"), "---\ntitle: FICX\nupdated: 2027-03-07\nstatus: current\nsources: []\n---\n## Now\nFICX.\n", "utf8");
  writeFileSync(join(book, "out", "oml-book.pdf"), "SYNTHETIC-PDF-BYTES", "utf8");
  return book;
}

test("archive-book and restore-book move every file untouched, enforce read-only archive, and reverse cleanly", () => {
  const home = tempHome();
  const book = seedInventedBook(home);
  const archiveDest = join(home, ".oml-desk", "archive", "book-2026-12");

  const arch = runScript("scripts/archive-book.ts", [], home);
  expect(arch.status).toBe(0);
  const archOut = JSON.parse(arch.stdout);
  expect(archOut.ok).toBe(true);
  expect(archOut.from).toBe(book);
  expect(archOut.to).toBe(archiveDest);
  expect(existsSync(book)).toBe(false);

  // Every single file (including now.md, now.inputs.json, .bak, names/, out/) moved with nothing dropped.
  for (const rel of [
    "portfolio.md", "weekly.md", "now.md", "now.inputs.json",
    "portfolio.md.bak-2027-02-01", "names/FICX.md", "out/oml-book.pdf",
  ]) {
    expect(existsSync(join(archiveDest, rel)), `archived ${rel}`).toBe(true);
  }
  expect(readFileSync(join(archiveDest, "now.md"), "utf8")).toContain("edits are overwritten");
  expect(readFileSync(join(archiveDest, "out", "oml-book.pdf"), "utf8")).toBe("SYNTHETIC-PDF-BYTES");

  // Archive files and directories are read-only (no write bits).
  expect(statSync(archiveDest).mode & 0o222).toBe(0);
  expect(statSync(join(archiveDest, "portfolio.md")).mode & 0o222).toBe(0);
  expect(statSync(join(archiveDest, "names")).mode & 0o222).toBe(0);
  expect(() => writeFileSync(join(archiveDest, "should-fail.md"), "nope")).toThrow();

  // Reverse script restores permissions and moves everything back byte-identical.
  const rest = runScript("scripts/restore-book.ts", [], home);
  expect(rest.status).toBe(0);
  const restOut = JSON.parse(rest.stdout);
  expect(restOut.ok).toBe(true);
  expect(restOut.from).toBe(archiveDest);
  expect(restOut.to).toBe(book);
  expect(existsSync(archiveDest)).toBe(false);
  expect(existsSync(book)).toBe(true);
  expect(statSync(book).mode & 0o200).not.toBe(0);
  expect(statSync(join(book, "portfolio.md")).mode & 0o200).not.toBe(0);
  expect(readFileSync(join(book, "now.inputs.json"), "utf8")).toBe("{\"generatedAt\":\"2027-03-07T06:55:00Z\"}\n");
  expect(readFileSync(join(book, "portfolio.md.bak-2027-02-01"), "utf8")).toBe("Backup text\n");
  expect(readFileSync(join(book, "out", "oml-book.pdf"), "utf8")).toBe("SYNTHETIC-PDF-BYTES");

  // Writable again after restore.
  writeFileSync(join(book, "writable-check.tmp"), "ok", "utf8");
  expect(existsSync(join(book, "writable-check.tmp"))).toBe(true);
});

test("with DESK_DATA_DIR set, archive-book and restore-book work in that folder and never touch the home folder's Book", () => {
  const home = tempHome(), data = join(home, "copy-of-data");
  const homeBook = seedInventedBook(home);
  writeFileSync(join(homeBook, "live-marker.md"), "live\n", "utf8");
  const book = seedInventedBook(home, data);
  const archiveDest = join(data, "archive", "book-2026-12");

  const arch = runScript("scripts/archive-book.ts", [], home, data);
  expect(arch.status, arch.stderr).toBe(0);
  expect(JSON.parse(arch.stdout)).toMatchObject({ ok: true, from: book, to: archiveDest });
  expect(existsSync(book)).toBe(false);
  expect(existsSync(join(archiveDest, "portfolio.md"))).toBe(true);

  // The home folder's Book stays where it is, and no archive appears beside it.
  expect(readFileSync(join(homeBook, "live-marker.md"), "utf8")).toBe("live\n");
  expect(existsSync(join(home, ".oml-desk", "archive"))).toBe(false);

  // A path inside the home folder's data is outside the configured data folder and is refused.
  const outside = runScript("scripts/archive-book.ts", ["--book", homeBook], home, data);
  expect(outside.status).not.toBe(0);
  expect(outside.stderr).toContain("Refused");

  const rest = runScript("scripts/restore-book.ts", [], home, data);
  expect(rest.status, rest.stderr).toBe(0);
  expect(JSON.parse(rest.stdout)).toMatchObject({ ok: true, from: archiveDest, to: book });
  expect(existsSync(join(book, "portfolio.md"))).toBe(true);
  expect(existsSync(archiveDest)).toBe(false);
  expect(readFileSync(join(homeBook, "live-marker.md"), "utf8")).toBe("live\n");
  expect(existsSync(join(home, ".oml-desk", "archive"))).toBe(false);
});

test("both archive-book and restore-book refuse any path outside ~/.oml-desk/book and ~/.oml-desk/archive", () => {
  const home = tempHome();
  seedInventedBook(home);
  const outsideDir = join(home, "outside");
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(join(home, ".oml-desk", "notes"), { recursive: true });

  const badArchiveCases = [
    ["--book", outsideDir],
    ["--book", join(home, ".oml-desk", "notes")],
    ["--book", "/tmp/not-allowed"],
    ["--archive", outsideDir],
    ["--archive", join(home, ".oml-desk", "archive")],
    ["--archive", join(home, ".oml-desk", "archive", "..", "notes")],
    ["--archive", join(home, ".oml-desk", "archive", "nested", "deep")],
    ["--name", "../escape"],
    ["--name", "a/b"],
  ];
  for (const args of badArchiveCases) {
    const res = runScript("scripts/archive-book.ts", args, home);
    expect(res.status, `archive should refuse ${args.join(" ")}`).not.toBe(0);
    expect(res.stderr).toContain("Refused:");
  }
  // Book stays completely untouched after every refusal.
  expect(existsSync(join(home, ".oml-desk", "book", "portfolio.md"))).toBe(true);

  const badRestoreCases = [
    ["--book", outsideDir],
    ["--book", join(home, ".oml-desk", "notes")],
    ["--archive", outsideDir],
    ["--archive", join(home, ".oml-desk", "archive")],
    ["--archive", join(home, ".oml-desk", "archive", "..", "book")],
    ["--name", "../escape"],
  ];
  for (const args of badRestoreCases) {
    const res = runScript("scripts/restore-book.ts", args, home);
    expect(res.status, `restore should refuse ${args.join(" ")}`).not.toBe(0);
    expect(res.stderr).toContain("Refused:");
  }

  // Symlink escape on book or archive is refused.
  const symHome = tempHome();
  mkdirSync(join(symHome, ".oml-desk"), { recursive: true });
  const realOutside = join(symHome, "real-outside");
  mkdirSync(realOutside, { recursive: true });
  symlinkSync(realOutside, join(symHome, ".oml-desk", "book"));
  const symRes = runScript("scripts/archive-book.ts", [], symHome);
  expect(symRes.status).not.toBe(0);
  expect(symRes.stderr).toContain("Refused:");

  const symHome2 = tempHome();
  seedInventedBook(symHome2);
  const realOutside2 = join(symHome2, "real-outside-arch");
  mkdirSync(realOutside2, { recursive: true });
  symlinkSync(realOutside2, join(symHome2, ".oml-desk", "archive"));
  const symRes2 = runScript("scripts/archive-book.ts", [], symHome2);
  expect(symRes2.status).not.toBe(0);
  expect(symRes2.stderr).toContain("Refused:");
});

test("R5: mixed original modes (0440, 0640, 0660) round-trip exactly without leaving a manifest in restored book/", () => {
  const home = tempHome();
  const book = seedInventedBook(home);
  const archiveDest = join(home, ".oml-desk", "archive", "book-2026-12");

  const f440 = join(book, "readonly.md");
  const f640 = join(book, "groupread.md");
  const f660 = join(book, "groupwrite.md");
  writeFileSync(f440, "readonly\n", "utf8");
  writeFileSync(f640, "groupread\n", "utf8");
  writeFileSync(f660, "groupwrite\n", "utf8");
  chmodSync(f440, 0o440);
  chmodSync(f640, 0o640);
  chmodSync(f660, 0o660);
  chmodSync(join(book, "names"), 0o750);

  const arch = runScript("scripts/archive-book.ts", [], home);
  expect(arch.status).toBe(0);
  expect(statSync(join(archiveDest, "readonly.md")).mode & 0o222).toBe(0);
  expect(statSync(join(archiveDest, "groupread.md")).mode & 0o222).toBe(0);
  expect(statSync(join(archiveDest, "groupwrite.md")).mode & 0o222).toBe(0);

  const rest = runScript("scripts/restore-book.ts", [], home);
  expect(rest.status).toBe(0);
  expect(statSync(f440).mode & 0o777).toBe(0o440);
  expect(statSync(f640).mode & 0o777).toBe(0o640);
  expect(statSync(f660).mode & 0o777).toBe(0o660);
  expect(statSync(join(book, "names")).mode & 0o777).toBe(0o750);
  // Manifest file must not remain inside the restored book/.
  expect(existsSync(join(book, ".book-archive-manifest.json"))).toBe(false);
});

test("R5: refuses internal symlinks and dangling symlinks before any rename or chmod, leaving both trees untouched", () => {
  // 1. Internal valid symlink inside book/ -> archive refuses, book/ untouched (still writable, not moved).
  const home1 = tempHome();
  const book1 = seedInventedBook(home1);
  const beforeMode1 = statSync(join(book1, "portfolio.md")).mode & 0o777;
  symlinkSync(join(book1, "portfolio.md"), join(book1, "names", "alias.md"));
  const r1 = runScript("scripts/archive-book.ts", [], home1);
  expect(r1.status).not.toBe(0);
  expect(r1.stderr).toContain("Refused:");
  expect(existsSync(join(book1, "portfolio.md"))).toBe(true);
  expect(statSync(join(book1, "portfolio.md")).mode & 0o777).toBe(beforeMode1);
  expect(existsSync(join(home1, ".oml-desk", "archive", "book-2026-12"))).toBe(false);

  // 2. Dangling symlink inside book/ -> archive refuses, book/ untouched.
  const home2 = tempHome();
  const book2 = seedInventedBook(home2);
  symlinkSync(join(home2, "does-not-exist"), join(book2, "dangling.md"));
  const r2 = runScript("scripts/archive-book.ts", [], home2);
  expect(r2.status).not.toBe(0);
  expect(r2.stderr).toContain("Refused:");
  expect(existsSync(join(book2, "portfolio.md"))).toBe(true);
  expect(existsSync(join(home2, ".oml-desk", "archive", "book-2026-12"))).toBe(false);

  // 3. Dangling symlink at archive destination -> archive refuses (lstat catches what existsSync misses!), book/ untouched.
  const home3 = tempHome();
  const book3 = seedInventedBook(home3);
  mkdirSync(join(home3, ".oml-desk", "archive"), { recursive: true });
  symlinkSync(join(home3, "nowhere"), join(home3, ".oml-desk", "archive", "book-2026-12"));
  const r3 = runScript("scripts/archive-book.ts", [], home3);
  expect(r3.status).not.toBe(0);
  expect(r3.stderr).toContain("Refused:");
  expect(existsSync(join(book3, "portfolio.md"))).toBe(true);

  // 4. Dangling symlink at restore book destination -> restore refuses, archive stays untouched and read-only.
  const home4 = tempHome();
  seedInventedBook(home4);
  expect(runScript("scripts/archive-book.ts", [], home4).status).toBe(0);
  const arch4 = join(home4, ".oml-desk", "archive", "book-2026-12");
  symlinkSync(join(home4, "nowhere"), join(home4, ".oml-desk", "book"));
  const r4 = runScript("scripts/restore-book.ts", [], home4);
  expect(r4.status).not.toBe(0);
  expect(r4.stderr).toContain("Refused:");
  expect(existsSync(join(arch4, "portfolio.md"))).toBe(true);
  expect(statSync(join(arch4, "portfolio.md")).mode & 0o222).toBe(0);

  // 5. Internal symlink inside archive -> restore refuses before any chmod/rename, archive stays read-only and book/ stays absent.
  const home5 = tempHome();
  seedInventedBook(home5);
  expect(runScript("scripts/archive-book.ts", [], home5).status).toBe(0);
  const arch5 = join(home5, ".oml-desk", "archive", "book-2026-12");
  chmodSync(join(arch5, "names"), 0o700);
  symlinkSync(join(arch5, "portfolio.md"), join(arch5, "names", "injected.md"));
  chmodSync(join(arch5, "names"), 0o500);
  const r5 = runScript("scripts/restore-book.ts", [], home5);
  expect(r5.status).not.toBe(0);
  expect(r5.stderr).toContain("Refused:");
  expect(existsSync(join(home5, ".oml-desk", "book"))).toBe(false);
  expect(statSync(join(arch5, "portfolio.md")).mode & 0o222).toBe(0);
  expect(statSync(join(arch5, "names")).mode & 0o222).toBe(0);
});

test("R4/R5: restore puts current weekly/latest.md back into book/weekly.md for a rollback", () => {
  const home = tempHome();
  const book = seedInventedBook(home);
  expect(runScript("scripts/archive-book.ts", [], home).status).toBe(0);

  const weeklyDir = join(home, ".oml-desk", "weekly");
  mkdirSync(weeklyDir, { recursive: true });
  const newerWeekly = "---\ntitle: This week\nupdated: 2027-03-14\nstatus: current\nfirst: true\nsources: []\n---\n## Now\nNewer weekly after the archive.\n";
  writeFileSync(join(weeklyDir, "latest.md"), newerWeekly, "utf8");

  const rest = runScript("scripts/restore-book.ts", [], home);
  expect(rest.status).toBe(0);
  expect(JSON.parse(rest.stdout).weeklyRestored).toBe(true);
  expect(readFileSync(join(book, "weekly.md"), "utf8")).toBe(newerWeekly);
});

test("R5: restore refuses symlinked or dangling weekly parent and non-file archived weekly.md before mutating archive or manifest", () => {
  const snapshotArchive = (archiveDir: string) => {
    const manifestPath = join(archiveDir, ".book-archive-manifest.json");
    return {
      rootMode: statSync(archiveDir).mode & 0o777,
      portfolioMode: statSync(join(archiveDir, "portfolio.md")).mode & 0o777,
      portfolioText: readFileSync(join(archiveDir, "portfolio.md"), "utf8"),
      manifestMode: statSync(manifestPath).mode & 0o777,
      manifestText: readFileSync(manifestPath, "utf8"),
    };
  };

  // 1. weekly parent symlink pointing outside ~/.oml-desk with a regular latest.md inside.
  const home1 = tempHome();
  seedInventedBook(home1);
  expect(runScript("scripts/archive-book.ts", [], home1).status).toBe(0);
  const arch1 = join(home1, ".oml-desk", "archive", "book-2026-12");
  const before1 = snapshotArchive(arch1);
  const outsideWeekly = join(home1, "outside-weekly");
  mkdirSync(outsideWeekly, { recursive: true });
  writeFileSync(join(outsideWeekly, "latest.md"), "---\ntitle: Outside\nupdated: 2027-03-14\nstatus: current\nsources: []\n---\n## Now\nEscaped.\n", "utf8");
  symlinkSync(outsideWeekly, join(home1, ".oml-desk", "weekly"));

  const r1 = runScript("scripts/restore-book.ts", [], home1);
  expect(r1.status).not.toBe(0);
  expect(r1.stderr).toContain("Refused:");
  expect(existsSync(join(home1, ".oml-desk", "book"))).toBe(false);
  expect(snapshotArchive(arch1)).toEqual(before1);

  // 2. Dangling weekly parent symlink.
  const home2 = tempHome();
  seedInventedBook(home2);
  expect(runScript("scripts/archive-book.ts", [], home2).status).toBe(0);
  const arch2 = join(home2, ".oml-desk", "archive", "book-2026-12");
  const before2 = snapshotArchive(arch2);
  symlinkSync(join(home2, "does-not-exist-weekly"), join(home2, ".oml-desk", "weekly"));

  const r2 = runScript("scripts/restore-book.ts", [], home2);
  expect(r2.status).not.toBe(0);
  expect(r2.stderr).toContain("Refused:");
  expect(existsSync(join(home2, ".oml-desk", "book"))).toBe(false);
  expect(snapshotArchive(arch2)).toEqual(before2);

  // 3. Archive contains a directory named weekly.md while a valid weekly/latest.md exists.
  const home3 = tempHome();
  const book3 = seedInventedBook(home3);
  rmSync(join(book3, "weekly.md"));
  mkdirSync(join(book3, "weekly.md"), { recursive: true });
  writeFileSync(join(book3, "weekly.md", "nested.txt"), "dir content\n", "utf8");
  expect(runScript("scripts/archive-book.ts", [], home3).status).toBe(0);
  const arch3 = join(home3, ".oml-desk", "archive", "book-2026-12");
  const before3 = snapshotArchive(arch3);
  const beforeDirMode = statSync(join(arch3, "weekly.md")).mode & 0o777;
  const weeklyDir3 = join(home3, ".oml-desk", "weekly");
  mkdirSync(weeklyDir3, { recursive: true });
  writeFileSync(join(weeklyDir3, "latest.md"), "---\ntitle: This week\nupdated: 2027-03-14\nstatus: current\nsources: []\n---\n## Now\nNewer.\n", "utf8");

  const r3 = runScript("scripts/restore-book.ts", [], home3);
  expect(r3.status).not.toBe(0);
  expect(r3.stderr).toContain("Refused:");
  expect(existsSync(join(home3, ".oml-desk", "book"))).toBe(false);
  expect(snapshotArchive(arch3)).toEqual(before3);
  expect(statSync(join(arch3, "weekly.md")).mode & 0o777).toBe(beforeDirMode);
  expect(readFileSync(join(arch3, "weekly.md", "nested.txt"), "utf8")).toBe("dir content\n");
});
