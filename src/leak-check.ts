import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type Finding = { path: string; line: number; rule: string };
export type Exemption = { path: string; rule: string; reason: string; value?: RegExp };
export type LargeFileAllowance = { path: string; reason: string };
export type LeakOptions = {
  patternsFile?: string;
  /** The installation's data folder; the owner-prose and owner-fund rules derive from it. */
  dataDir?: string;
  /** The tree being scanned; its tracked configuration defines public vocabulary. */
  root?: string;
  exemptions?: readonly Exemption[];
  largeFileAllowlist?: readonly LargeFileAllowance[];
};

// Exempt only independently public material or explicit synthetic test data, never owner data.
// The installation's public SEC role contact is added from its own configuration; see secRoleExemptions.
export const PUBLIC_EXEMPTIONS: readonly Exemption[] = [
  { path: "test/daily-page.test.ts", rule: "ibkr-account", value: new RegExp("^U" + "1234567$"), reason: "Synthetic account used to test account-number redaction." },
  ...["test/fixtures/web-coverage-probe.ts", "test/fixtures/web-probe.ts", "test/web-coverage.test.ts", "test/fixtures/web-live-state-probe.ts"].map(path =>
    ({ path, rule: "ibkr-account", value: new RegExp("^U" + "987654321$"), reason: "Synthetic account used to test account-number redaction." })),
  { path: "test/theme-strength-sources.test.ts", rule: "ibkr-account", value: new RegExp("^F" + "24539102$"), reason: "Synthetic foreign CUSIP collision used to test ticker filtering, not a broker account." },
  { path: "test/scoreboard-effort.test.ts", rule: "owner-prose:dated", value: /^Nov 20$/, reason: "Invented date in an expected scoreboard line, not a real day." },
];
export const LARGE_FILE_ALLOWLIST: readonly LargeFileAllowance[] = [];
const MAX_BYTES = 512 * 1024;

type Match = { index: number; value: string };
type Rule = {
  name: string;
  regex?: RegExp;
  /** For rules that are not one regular expression; returns indexes into the original text. */
  find?: (text: string) => Match[];
  accept?: (value: string, text: string, index: number) => boolean;
  /** Private rules come from the data folder and cannot be exempted by PUBLIC_EXEMPTIONS. */
  private?: boolean;
  /** Prose rules read only text files' contents and commit messages, never path names. */
  prose?: boolean;
};
const examples = /^(?:example|example-user|user|username|name|alice|bob|test|synthetic|runner|<[^/]+>)$/i;
const ownerPhrase = /\b(?:(?:The|the) owner(?:'s)?|[Oo]wner's)\b/;
/** The owner phrase on the match's line or on the line directly before or after it. */
function nearOwner(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1, lineEnd = text.indexOf("\n", index);
  const from = lineStart > 0 ? text.lastIndexOf("\n", lineStart - 2) + 1 : 0;
  const after = lineEnd < 0 ? -1 : text.indexOf("\n", lineEnd + 1);
  return ownerPhrase.test(text.slice(from, lineEnd < 0 ? text.length : after < 0 ? text.length : after));
}
const rules: Rule[] = [
  { name: "private-key", regex: /-----BEGIN (?:(?:[A-Z0-9]+ )*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g },
  { name: "github-token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "slack-app-token", regex: /\bxapp-\d+-[A-Za-z0-9-]{20,}\b/g },
  { name: "aws-access-key", regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "telegram-bot-token", regex: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g },
  { name: "ai-api-key", regex: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|svcacct-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})\b/g },
  { name: "absolute-home-path", regex: /\/(?:home|Users)\/[^\s/"'`]+\//g,
    accept: value => !examples.test(value.split("/")[2]!) },
  { name: "email", regex: /(?<![A-Z0-9.!#$%&'*+/=?^_`{|}~-])[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}/gi,
    accept: (value, text, index) => {
      // A URL password followed by @host is not an email address.
      if (/\b[a-z][a-z\d+.-]*:\/\/[^/\s@]*:$/i.test(text.slice(0, index))) return false;
      const [local, domain] = value.toLowerCase().split("@");
      return !/(?:^|[.+_-])no-?reply(?:$|[.+_-])/.test(local!) &&
        !/^(?:[^.]+\.)*(?:example\.(?:com|org|net)|example|invalid|test)$/.test(domain!);
    } },
  { name: "ibkr-account", regex: /\b(?:DU|U|F)\d{5,9}\b/g },
  // Public text names the owner as "the owner" and "they"; a gendered pronoun is taken for prose about one person.
  // Case-sensitive on purpose: "HE" can be a ticker.
  { name: "owner-prose:pronoun", prose: true, regex: /\b(?:[Ss]?[Hh]e|[Hh]is|[Hh]im|[Hh]imself|[Hh]ers?|[Hh]erself)\b/g },
  // A day beside the owner reads as a story about the owner.
  { name: "owner-prose:dated", prose: true, regex: /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.? \d{1,2}\b/g,
    accept: (_value, text, index) => nearOwner(text, index) },
  { name: "owner-prose:price", prose: true, regex: /\$\d[\d,]*\.\d+/g, accept: (_value, text, index) => nearOwner(text, index) },
];
const prosePath = /\.(?:ts|tsx|js|mjs|sh|md|json|txt|toml|yml|yaml|service|timer|html|css)$/;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const expand = (p: string) => p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;

export function privateDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(expand(env.DESK_DATA_DIR ?? join(homedir(), ".oml-desk")));
}

export function privatePatternsPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(expand(env.DESK_LEAK_PATTERNS ?? join(privateDataDir(env), "private", "leak-patterns.txt")));
}

/** Missing is a public clone; any other read failure blocks the check. Errors never carry contents. */
function readOptional(file: string, label: string): string | undefined {
  try { return readFileSync(file, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw new Error(`Cannot read ${label}.`); }
}
const listLines = (body: string) => body.split(/\r?\n/).flatMap((raw, i) => {
  const value = raw.trim();
  return value && !value.startsWith("#") ? [{ value, line: i + 1 }] : [];
});

/** Where this project is published. A private pattern may match inside this exact address and nowhere else. */
export const PUBLIC_ADDRESS = "https://github.com/lamosty/portfolio-desk.git";
function outsidePublicAddress(value: string, text: string, index: number): boolean {
  for (let at = text.indexOf(PUBLIC_ADDRESS); at >= 0; at = text.indexOf(PUBLIC_ADDRESS, at + 1))
    if (index >= at && index + value.length <= at + PUBLIC_ADDRESS.length) return false;
  return true;
}

function privateRules(file?: string): Rule[] {
  if (!file) return [];
  const body = readOptional(file, "private leak patterns");
  if (body === undefined) return [];
  return listLines(body).map(({ value, line }) => {
    try {
      // Unicode letter/number boundaries also work for names and paths with punctuation.
      const source = value.startsWith("re:") ? value.slice(3) :
        `(?<![\\p{L}\\p{N}_])${escapeRegex(value)}(?![\\p{L}\\p{N}_])`;
      if (!source) throw new Error();
      return { name: `private-pattern:line-${line}`, regex: new RegExp(source, "giu"), private: true, accept: outsidePublicAddress };
    } catch { throw new Error(`Invalid private leak pattern at line ${line}.`); }
  });
}

const straightQuotes = (text: string) => text.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"');
/** Both sides of an owner-prose comparison: lower case, straight quotes, one space for any white space. */
export function normaliseProse(text: string): string {
  return straightQuotes(text).toLowerCase().replace(/\s+/g, " ");
}
/** The normalised text with, for each of its characters, the index of the original character it came from. */
function normaliseWithIndex(text: string): { text: string; from: number[] } {
  const source = straightQuotes(text), out: string[] = [], from: number[] = [];
  let space = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (/\s/.test(ch)) { if (!space) { out.push(" "); from.push(i); space = true; } continue; }
    space = false;
    // A few characters lower-case into two; the extra unit maps to the same original character.
    for (const unit of ch.toLowerCase()) { out.push(unit); from.push(i); }
  }
  return { text: out.join(""), from };
}

const figurePattern = /\$\d{1,3}(?:,\d{3})+(?:\.\d+)?|\$\d+\.\d+|\$\d{4,}/g;
const wordBefore = "(?<![\\p{L}\\p{N}_])", wordAfter = "(?![\\p{L}\\p{N}_])";

function readJson(file: string, label: string): unknown {
  const body = readOptional(file, label);
  if (body === undefined) return undefined;
  try { return JSON.parse(body); } catch { throw new Error(`Cannot read ${label}.`); }
}
const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
/** Fund names and symbols only; public tickers and common words in the config would match hundreds of files. */
function fundIdentifiers(config: unknown, plans: unknown): unknown[] {
  const c = record(config), out: unknown[] = [];
  for (const comparator of Object.values(record(record(c.wealth).comparators))) out.push(record(comparator).symbol);
  out.push(record(c.ladder).hurdleSymbol);
  const trades = record(c.tradesVsNothing);
  for (const proxy of list(trades.proxies)) out.push(record(proxy).symbol, record(proxy).label);
  out.push(...list(trades.pencePrefixedGbp));
  const drivers = record(c.drivers);
  out.push(...list(drivers.nonDollarTwins), ...Object.keys(record(drivers.instrumentFactors)));
  for (const [key, entry] of Object.entries(record(record(c.dailyPage).instruments)))
    if (record(entry).kind === "fund") out.push(key, record(entry).name);
  for (const plan of list(plans)) {
    const p = record(plan);
    out.push(p.name, p.planId, p.scoreSymbol, ...list(p.instruments).map(i => record(i).symbol));
  }
  return out;
}
function wholeWord(id: string): RegExp {
  return new RegExp(`${wordBefore}${escapeRegex(id)}${wordAfter}`, /\p{Ll}/u.test(id) ? "iu" : "u");
}

/** The owner-prose and owner-fund rules; each is quiet when its private file is absent, as in a public clone. */
function derivedRules(dataDir?: string, root?: string): Rule[] {
  if (!dataDir) return [];
  const dir = resolve(expand(dataDir));
  const allowBody = readOptional(join(dir, "private", "leak-allow.txt"), "the private leak allow list");
  const allowed = new Set(allowBody === undefined ? [] : listLines(allowBody).map(l => normaliseProse(l.value).trim()));
  const keep = (value: string) => !allowed.has(normaliseProse(value).trim());
  const out: Rule[] = [];

  const sourcesBody = readOptional(join(dir, "private", "owner-prose-sources.txt"), "the owner prose sources");
  if (sourcesBody !== undefined) {
    const passages = new Set<string>(), figures = new Set<string>();
    for (const { value, line } of listLines(sourcesBody)) {
      const file = resolve(dir, expand(value));
      const body = readOptional(file, "an owner prose source");
      if (body === undefined) throw new Error(`Owner prose source at line ${line} is missing.`);
      for (const sourceLine of straightQuotes(body).split("\n")) {
        for (const [, inner] of sourceLine.matchAll(/"([^"]*)"/g)) {
          if (inner!.length < 18) continue;
          const passage = normaliseProse(inner!).trim().replace(/[.,!?…]+$/, "").trim();
          if (passage && keep(passage)) passages.add(passage);
        }
      }
      for (const [figure] of body.matchAll(figurePattern)) if (keep(figure)) figures.add(figure);
    }
    if (passages.size) out.push({ name: "owner-prose:quote", private: true, find: text => {
      // The index map is built only for the rare file that holds a passage.
      const plain = normaliseProse(text), candidates = [...passages].filter(p => plain.includes(p));
      if (!candidates.length) return [];
      const norm = normaliseWithIndex(text), found: Match[] = [];
      for (const passage of candidates)
        for (let at = norm.text.indexOf(passage); at >= 0; at = norm.text.indexOf(passage, at + 1))
          found.push({ index: norm.from[at]!, value: passage });
      return found;
    } });
    if (figures.size) out.push({ name: "owner-prose:figure", private: true,
      regex: new RegExp(`(?:${[...figures].sort((a, b) => b.length - a.length).map(escapeRegex).join("|")})(?!\\d|[.,]\\d)`, "g") });
  }

  const ids = fundIdentifiers(readJson(join(dir, "desk.config.json"), "the private desk.config.json"),
    readJson(join(dir, "standing-plans.json"), "the private standing-plans.json"))
    .flatMap(v => typeof v === "string" && v.trim().length >= 2 ? [v.trim()] : []);
  const publicText = root ? ["desk.config.json", "config/standing-plans.example.json"]
    .map(f => readOptional(join(root, f), "the tracked configuration") ?? "").join("\n") : "";
  const funds = [...new Set(ids)].filter(id => keep(id) && !wholeWord(id).test(publicText));
  for (const [flags, group] of [["gu", funds.filter(id => !/\p{Ll}/u.test(id))], ["giu", funds.filter(id => /\p{Ll}/u.test(id))]] as const) {
    if (group.length) out.push({ name: "owner-fund", private: true,
      regex: new RegExp(`${wordBefore}(?:${group.sort((a, b) => b.length - a.length).map(escapeRegex).join("|")})${wordAfter}`, flags) });
  }
  return out;
}

const activeRules = (options: LeakOptions, root?: string) =>
  [...rules, ...privateRules(options.patternsFile), ...derivedRules(options.dataDir, root ?? options.root)];

const SEC_ROLE_PATHS = ["AGENTS.md", "docs/news-sources.md", "docs/setup.md", "src/data/sec.ts"];
/**
 * The public SEC role contact configured as `sec.contact` in the data folder's desk.config.json (the
 * same value the SEC client declares) may appear, as that exact address, on the named public paths.
 * A public clone has no data folder, so nothing is exempted there.
 */
export function secRoleExemptions(dataDir?: string): Exemption[] {
  if (!dataDir) return [];
  const sec = record(record(readJson(join(resolve(expand(dataDir)), "desk.config.json"), "the private desk.config.json")).sec);
  const contact = typeof sec.contact === "string" ? sec.contact.trim() : "";
  if (!/^[^\s@`]+@[^\s@`]+\.[^\s@`]+$/.test(contact)) return [];
  // The email scanner includes Markdown's opening backtick in its local part.
  const value = new RegExp(`^\`?${escapeRegex(contact)}$`, "i");
  return SEC_ROLE_PATHS.map(path => ({ path, rule: "email", value, reason: "The configured public SEC role contact; no owner or personal address is allowed." }));
}
/** Explicit exemptions replace the defaults; the defaults are the public list plus the configured SEC role contact. */
const withExemptions = (options: LeakOptions): LeakOptions =>
  options.exemptions ? options : { ...options, exemptions: [...PUBLIC_EXEMPTIONS, ...secRoleExemptions(options.dataDir)] };

/** Checks text such as a publication message with the same rules as file contents. */
export function scanText(text: string, path: string, options: LeakOptions = {}): Finding[] {
  return checkText(text, path, activeRules(options), withExemptions(options));
}

function checkText(text: string, path: string, active: Rule[], options: LeakOptions, pathOnly = false): Finding[] {
  const findings: Finding[] = [];
  const prose = !pathOnly && (path === "[commit-message]" || prosePath.test(path));
  for (const rule of active) {
    if (rule.prose && !prose) continue;
    const matches = rule.find ? rule.find(text) :
      Array.from(text.matchAll(new RegExp(rule.regex!.source, rule.regex!.flags)), m => ({ index: m.index, value: m[0] }));
    for (const match of matches) {
      if (rule.accept && !rule.accept(match.value, text, match.index)) continue;
      if (!rule.private && (options.exemptions ?? PUBLIC_EXEMPTIONS).some(e =>
        e.path === path && e.rule === rule.name && e.reason.trim() && (!e.value || new RegExp(e.value.source, e.value.flags.replace(/[gy]/g, "")).test(match.value)))) continue;
      const line = pathOnly ? 0 : text.slice(0, match.index).split("\n").length;
      if (!findings.some(f => f.line === line && f.rule === rule.name)) findings.push({ path, line, rule: rule.name });
    }
  }
  return findings;
}

/** Never follows symlinks. Returned findings contain locations and rule names only. */
export function scanFiles(root: string, files: readonly string[], given: LeakOptions = {}): Finding[] {
  const options = withExemptions(given), active = activeRules(options, root);
  const findings: Finding[] = [];
  const base = resolve(root);
  for (const file of files) {
    const full = resolve(base, file), rel = relative(base, full);
    if (isAbsolute(file) || rel === ".." || rel.startsWith(`..${sep}`) || !rel) throw new Error("Leak scan requires paths under its root.");
    const path = rel.split(sep).join("/");
    // Checking the leaf with lstat is insufficient if an ancestor is itself a symlink.
    for (let parent = dirname(full); parent !== base; parent = dirname(parent)) {
      if (lstatSync(parent).isSymbolicLink()) throw new Error("Leak scan cannot traverse a symlink directory.");
    }
    const pathFindings = checkText(path, path, active, options, true);
    // A leaking filename must not echo its own matched value in diagnostics.
    const safePath = pathFindings.length ? "[redacted-path]" : path;
    findings.push(...pathFindings.map(f => ({ ...f, path: safePath })));
    const stat = lstatSync(full);
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("Leak scan requires files or symlinks.");
    if (stat.size > MAX_BYTES && !(options.largeFileAllowlist ?? LARGE_FILE_ALLOWLIST).some(e => e.path === path && e.reason.trim())) {
      findings.push({ path: safePath, line: 0, rule: "file-over-512kb" });
    }
    const body = stat.isSymbolicLink() ? readlinkSync(full) : readFileSync(full).toString("utf8");
    findings.push(...checkText(body, path, active, options).map(f => ({ ...f, path: safePath })));
  }
  return findings;
}

/**
 * Checks the messages of every commit on HEAD, or only those after a baseline commit the repository knows
 * (`DESK_LEAK_BASELINE`, for an installation that keeps an older private history of its own), under the path `[commit-message]`. Findings name the commit's 8-character id as
 * their path, never the message. Without a repository or a commit there is nothing to read.
 */
export function scanCommitMessages(root: string, given: LeakOptions = {}, baseline = process.env.DESK_LEAK_BASELINE): Finding[] {
  const options = withExemptions(given);
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (git("rev-parse", "--verify", "--quiet", "HEAD^{commit}").status !== 0) return [];
  const known = !!baseline && git("cat-file", "-e", `${baseline}^{commit}`).status === 0;
  const log = git("log", "-z", "--format=%H%n%B", known ? `${baseline}..HEAD` : "HEAD");
  if (log.status !== 0) throw new Error("Cannot read commit messages.");
  const active = activeRules(options, root), findings: Finding[] = [];
  for (const entry of log.stdout.split("\0").filter(Boolean)) {
    const cut = entry.indexOf("\n"), id = entry.slice(0, cut).slice(0, 8);
    findings.push(...checkText(entry.slice(cut + 1), "[commit-message]", active, options).map(f => ({ ...f, path: `commit ${id}` })));
  }
  return findings;
}
