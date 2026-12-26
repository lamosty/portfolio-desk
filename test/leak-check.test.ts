import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PUBLIC_ADDRESS, scanCommitMessages, scanFiles, scanText, privateDataDir, privatePatternsPath } from "../src/leak-check";

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-leak-test-")); dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("generic credential shapes report only location and rule", () => {
  const values: [string, string][] = [
    ["private-key", ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ")],
    ["private-key", ["-----BEGIN", "PGP PRIVATE KEY BLOCK-----"].join(" ")],
    ["github-token", "ghp_" + "a".repeat(36)],
    ["github-token", "github_pat_" + "a".repeat(60)],
    ["slack-token", "xoxb-" + "1".repeat(12) + "-" + "a".repeat(24)],
    ["slack-app-token", "xapp-1-" + "a".repeat(30)],
    ["aws-access-key", "AKIA" + "A".repeat(16)],
    ["aws-access-key", "ASIA" + "B".repeat(16)],
    ["telegram-bot-token", "123456789:" + "a".repeat(35)],
    ["ai-api-key", "sk-" + "A".repeat(48)],
    ["ai-api-key", "sk-proj-" + "a".repeat(80)],
    ["ai-api-key", "sk-ant-api03-" + "a".repeat(80)],
  ];
  for (const [rule, value] of values) {
    const root = fixture(); writeFileSync(join(root, "sample.txt"), "safe\n" + value);
    const findings = scanFiles(root, ["sample.txt"]);
    expect(findings).toEqual([{ path: "sample.txt", line: 2, rule }]);
    expect(JSON.stringify(findings).includes(value)).toBe(false);
  }
});

test("home paths, personal email and brokerage identifiers are detected; obvious examples are public", () => {
  const home = ["", "home", "fictional-person", "project"].join("/");
  const mac = ["", "Users", "fictional-person", "project"].join("/");
  const mail = ["person", "fictional-company.net"].join("@");
  const account = "U" + "87654321";
  expect(scanText([home, mac, mail, account].join("\n"), "sample").map(f => [f.line, f.rule])).toEqual([
    [1, "absolute-home-path"], [2, "absolute-home-path"], [3, "email"], [4, "ibkr-account"],
  ]);
  const examples = ["/home/user/project", "/Users/alice/project", "person@example.org", "person@sub.example.com",
    "person@company.test", "123+noreply@github.com", "no-reply@github.com"];
  expect(scanText(examples.join("\n"), "sample")).toEqual([]);
  expect(scanText("Email:" + mail, "sample").map(f => f.rule)).toEqual(["email"]);
  expect(scanText("https://user:password@cdn.example-corporation.com/image", "sample")).toEqual([]);
});

test("the configured SEC role contact is exempt only as that exact address on named public paths", () => {
  // Example.org addresses never count as leaks, so the configured contact uses an invented company domain.
  const role = ["sec-role", "fictional-company.net"].join("@"), other = ["personal", "fictional-company.net"].join("@");
  const dataDir = fixture();
  writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ sec: { contact: role } }));
  for (const path of ["AGENTS.md", "docs/news-sources.md", "docs/setup.md", "src/data/sec.ts"])
    for (const text of [role, "`" + role + "`"]) {
      expect(scanText(text, path, { dataDir })).toEqual([]);
      // Without the installation's configuration (a public clone) nothing is exempt.
      expect(scanText(text, path).map(f => f.rule)).toEqual(["email"]);
    }
  expect(scanText(role, "unapproved.md", { dataDir }).map(f => f.rule)).toEqual(["email"]);
  expect(scanText(other, "AGENTS.md", { dataDir }).map(f => f.rule)).toEqual(["email"]);
  expect(scanText("prefix" + role, "AGENTS.md", { dataDir }).map(f => f.rule)).toEqual(["email"]);
  // A placeholder or missing contact exempts nothing, and example.org addresses pass regardless.
  for (const sec of [{}, { contact: "" }, { contact: "not an address" }]) {
    writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ sec }));
    expect(scanText(role, "AGENTS.md", { dataDir }).map(f => f.rule)).toEqual(["email"]);
  }
  writeFileSync(join(dataDir, "desk.config.json"), JSON.stringify({ sec: { contact: "sec-role@example.org" } }));
  expect(scanText("sec-role@example.org", "AGENTS.md", { dataDir })).toEqual([]);
  expect(scanText(role, "AGENTS.md", { dataDir }).map(f => f.rule)).toEqual(["email"]);
});

test("private literals ignore case and require whole words, regex patterns retain line numbers", () => {
  const root = fixture(), patternsFile = join(root, "patterns.txt");
  writeFileSync(patternsFile, "# synthetic private patterns\n\nDistinctive Person\nre:synthetic-[0-9]{4}\n");
  writeFileSync(join(root, "sample"), "DISTINCTIVE PERSON\nNotDistinctive PersonExtra\nsynthetic-4321\n");
  expect(scanFiles(root, ["sample"], { patternsFile })).toEqual([
    { path: "sample", line: 1, rule: "private-pattern:line-3" },
    { path: "sample", line: 3, rule: "private-pattern:line-4" },
  ]);
  expect(scanFiles(root, ["sample"], { patternsFile: join(root, "absent") })).toEqual([]);
  writeFileSync(patternsFile, "re:[\n");
  expect(() => scanFiles(root, ["sample"], { patternsFile })).toThrow("Invalid private leak pattern at line 1.");
});

test("a private pattern may match inside the project's own public address and nowhere else", () => {
  const root = fixture(), patternsFile = join(root, "patterns.txt");
  writeFileSync(patternsFile, "portfolio-desk\nre:desk\\.git now\n");
  const lines = [`git clone ${PUBLIC_ADDRESS} here`, "a folder named portfolio-desk", `${PUBLIC_ADDRESS} and portfolio-desk`,
    PUBLIC_ADDRESS.replace("portfolio-desk", "other/portfolio-desk"), `${PUBLIC_ADDRESS} now`];
  writeFileSync(join(root, "sample"), lines.join("\n"));
  expect(scanFiles(root, ["sample"], { patternsFile }).map(f => [f.line, f.rule])).toEqual([
    [2, "private-pattern:line-1"], [3, "private-pattern:line-1"], [4, "private-pattern:line-1"], [5, "private-pattern:line-2"]]);
});

test("private filename matches are redacted and symlink targets are checked without following them", () => {
  const root = fixture(), patternsFile = join(root, "patterns.txt");
  writeFileSync(patternsFile, "Distinctive Person\n");
  writeFileSync(join(root, "Distinctive Person.txt"), "safe");
  const found = scanFiles(root, ["Distinctive Person.txt"], { patternsFile });
  expect(found).toEqual([{ path: "[redacted-path]", line: 0, rule: "private-pattern:line-1" }]);
  symlinkSync("missing/Distinctive Person", join(root, "link"));
  expect(scanFiles(root, ["link"], { patternsFile })).toEqual([{ path: "link", line: 1, rule: "private-pattern:line-1" }]);
});

test("size allowance and content exemptions require an exact path and a reason", () => {
  const root = fixture(); writeFileSync(join(root, "large"), Buffer.alloc(512 * 1024 + 1));
  expect(scanFiles(root, ["large"])).toEqual([{ path: "large", line: 0, rule: "file-over-512kb" }]);
  expect(scanFiles(root, ["large"], { largeFileAllowlist: [{ path: "large", reason: "Public test corpus." }] })).toEqual([]);
  expect(scanFiles(root, ["large"], { largeFileAllowlist: [{ path: "large", reason: "" }] })).toHaveLength(1);
  const mail = ["contact", "fictional-company.net"].join("@");
  writeFileSync(join(root, "sample"), mail);
  const exemption = { path: "sample", rule: "email", value: new RegExp("^" + mail.replace(/\./g, "\\.") + "$"), reason: "Published corporate contact." };
  expect(scanFiles(root, ["sample"], { exemptions: [exemption] })).toEqual([]);
  expect(scanFiles(root, ["sample"], { exemptions: [{ ...exemption, path: "other" }] })).toHaveLength(1);
  const patternsFile = join(root, "patterns.txt"); writeFileSync(patternsFile, mail);
  expect(scanFiles(root, ["sample"], { patternsFile, exemptions: [exemption] }).map(f => f.rule)).toEqual(["private-pattern:line-1"]);
});

test("unsafe relative paths are refused and pattern locations honor explicit overrides", () => {
  const root = fixture(); mkdirSync(join(root, "nested"));
  expect(() => scanFiles(root, ["../outside"])).toThrow();
  const outside = fixture(); writeFileSync(join(outside, "file"), "private");
  symlinkSync(outside, join(root, "escape"));
  expect(() => scanFiles(root, ["escape/file"])).toThrow("symlink directory");
  expect(privatePatternsPath({ DESK_DATA_DIR: root })).toBe(join(root, "private", "leak-patterns.txt"));
  expect(privatePatternsPath({ DESK_DATA_DIR: root, DESK_LEAK_PATTERNS: join(root, "override") })).toBe(join(root, "override"));
  expect(privateDataDir({ DESK_DATA_DIR: root })).toBe(root);
});

// Trigger words are assembled at run time so this file itself stays clean for the tree test.
const pronoun = "h" + "is", owner = ["the", "owner"].join(" ");
const quote = "Fictex will double " + "the dividend next year";
function privateData(files: Record<string, string>) {
  const dataDir = fixture(), root = fixture();
  for (const [name, body] of Object.entries(files)) { mkdirSync(join(dataDir, name, ".."), { recursive: true }); writeFileSync(join(dataDir, name), body); }
  return { dataDir, root };
}
const write = (root: string, name: string, body: string) => { writeFileSync(join(root, name), body); return name; };

test("owner prose sources yield quoted passages, wrapped or recased, and dollar figures", () => {
  const { dataDir, root } = privateData({
    "private/owner-prose-sources.txt": "# synthetic\n\nnotes/chat.md\n",
    "notes/chat.md": `They said “${quote}.” and "short words" then paid $` + "12,345.67 and $" + "1,200 in all.\n",
  });
  const files = [
    write(root, "wrapped.md", "safe\nFICTEX will DOUBLE\n   the dividend next year!\n"),
    write(root, "figures.txt", "$" + "12,345.67\n$" + "1,200.5 and $" + "1,2000\nprice $" + "1,200, then\n"),
    write(root, "short.md", "short words\n"),
  ];
  const found = scanFiles(root, files, { dataDir });
  expect(found).toEqual([
    { path: "wrapped.md", line: 2, rule: "owner-prose:quote" },
    { path: "figures.txt", line: 1, rule: "owner-prose:figure" },
    { path: "figures.txt", line: 3, rule: "owner-prose:figure" },
  ]);
  expect(JSON.stringify(found).toLowerCase().includes("dividend")).toBe(false);
  expect(scanText("“" + quote + "”", "[commit-message]", { dataDir }).map(f => f.rule)).toEqual(["owner-prose:quote"]);
});

test("the allow list drops passages, figures and fund names but never the private patterns", () => {
  const { dataDir, root } = privateData({
    "private/owner-prose-sources.txt": "chat.md\n",
    "chat.md": `"${quote}" cost $` + "4,321\n",
    "private/leak-allow.txt": `# public phrases\n${quote.toUpperCase()}\n$` + "4,321\nFICY\n",
    "private/leak-patterns.txt": "FICY\n",
    "desk.config.json": JSON.stringify({ ladder: { hurdleSymbol: "FICY" } }),
  });
  const name = write(root, "sample.md", `${quote} at $` + "4,321 and FICY\n");
  expect(scanFiles(root, [name], { dataDir, patternsFile: join(dataDir, "private", "leak-patterns.txt") }).map(f => f.rule)).toEqual(["private-pattern:line-1"]);
});

test("a listed owner prose source that is missing blocks the check; an absent data folder is a quiet public clone", () => {
  const { dataDir, root } = privateData({ "private/owner-prose-sources.txt": "# synthetic\n" + join(fixture(), "gone.md") + "\n" });
  const name = write(root, "sample.md", "FICY " + pronoun + " fund\n");
  expect(() => scanFiles(root, [name], { dataDir })).toThrow("Owner prose source at line 2 is missing.");
  const clone = fixture();
  expect(scanFiles(root, [name], { dataDir: clone }).map(f => f.rule)).toEqual(["owner-prose:pronoun"]);
  expect(scanFiles(root, [name]).map(f => f.rule)).toEqual(["owner-prose:pronoun"]);
});

test("owner funds match whole words, honour case for symbols and skip the tracked public vocabulary", () => {
  const { dataDir, root } = privateData({
    "desk.config.json": JSON.stringify({
      ladder: { hurdleSymbol: "FICY" },
      tradesVsNothing: { proxies: [{ symbol: "FICV", label: "Fictex Value Fund", substitute: "FICS", kind: "listing" }] },
      dailyPage: { instruments: { FICZ: { kind: "fund", name: "Fictex World Fund" }, FICX: { kind: "company", name: "Fictex" } } },
    }),
    "standing-plans.json": JSON.stringify([{ name: "Fictex weekly", planId: "fictex-weekly", scoreSymbol: "FICY", instruments: [{ symbol: "FICW" }, { symbol: "X" }] }]),
  });
  write(root, "desk.config.json", JSON.stringify({ benchmark: "FICW" }));
  const name = write(root, "sample.ts", [
    "FICZ", "ficz", "fictex world fund", "FICX and Fictex", "XFICZ FICY_ FICZ1", "FICW", "FICS", "Fictex-Weekly", "FICV",
  ].join("\n"));
  const found = scanFiles(root, [name], { dataDir });
  expect(found.map(f => f.line).sort((a, b) => a - b)).toEqual([1, 3, 8, 9]);
  expect(found.every(f => f.rule === "owner-fund")).toBe(true);
  // Private rules ignore public exemptions.
  expect(scanFiles(root, [name], { dataDir, exemptions: [{ path: name, rule: "owner-fund", reason: "Never applies." }] })).toHaveLength(4);
  // Without a root there is no public vocabulary to skip.
  expect(scanText("FICW", "sample.ts", { dataDir }).map(f => f.rule)).toEqual(["owner-fund"]);
});

test("public prose rules read only text files and commit messages, never path names", () => {
  const root = fixture();
  const story = ["Nov" + " 3", owner + " approved it"].join("\n");
  const priced = `at $` + "12.50 for " + owner;
  const body = [pronoun + " pick", "HE and HIS are tickers", story, "", "", "Dec" + " 9 alone", "", "", priced].join("\n");
  for (const name of ["a.ts", "a.md", "a.json", "a.service"]) {
    write(root, name, body);
    expect(scanFiles(root, [name]).map(f => [f.line, f.rule])).toEqual([[1, "owner-prose:pronoun"], [3, "owner-prose:dated"], [10, "owner-prose:price"]]);
  }
  for (const name of ["a.htm", "a.csv", "a.woff2"]) { write(root, name, body); expect(scanFiles(root, [name])).toEqual([]); }
  write(root, pronoun + " notes.md", "safe");
  expect(scanFiles(root, [pronoun + " notes.md"])).toEqual([]);
  expect(scanText(body, "[commit-message]").map(f => f.rule)).toEqual(["owner-prose:pronoun", "owner-prose:dated", "owner-prose:price"]);
  const exemption = { path: "a.md", rule: "owner-prose:dated", value: new RegExp("^Nov" + " 3$"), reason: "Invented date." };
  expect(scanFiles(root, ["a.md"], { exemptions: [exemption] }).map(f => f.rule)).toEqual(["owner-prose:pronoun", "owner-prose:price"]);
});

test("commit messages after the baseline are read and reported by commit id and rule only", () => {
  const { dataDir } = privateData({ "desk.config.json": JSON.stringify({ ladder: { hurdleSymbol: "FICY" } }) });
  const repo = fixture();
  const env = { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.org", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.org" };
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], { env, encoding: "utf8" }).stdout.trim();
  expect(scanCommitMessages(repo, { dataDir })).toEqual([]);
  git("init", "-q", "-b", "main");
  expect(scanCommitMessages(repo, { dataDir })).toEqual([]);
  git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "feat: bought FICY");
  const first = git("rev-parse", "HEAD");
  git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "fix: wording\n\nas " + pronoun + " note said");
  const second = git("rev-parse", "HEAD");
  const all = scanCommitMessages(repo, { dataDir });
  expect(all).toEqual([
    { path: `commit ${second.slice(0, 8)}`, line: 3, rule: "owner-prose:pronoun" },
    { path: `commit ${first.slice(0, 8)}`, line: 1, rule: "owner-fund" },
  ]);
  expect(scanCommitMessages(repo, { dataDir }, first)).toEqual([all[0]!]);
});
