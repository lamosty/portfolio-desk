import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { scanFiles, scanText, privatePatternsPath, type Finding } from "../src/leak-check";

export type SnapshotOptions = {
  sourceRoot?: string;
  dataDir?: string;
  patternsFile?: string;
  commit?: string;
  out?: string;
  author?: string;
  message?: string;
  dryRun?: boolean;
};
export type FileCounts = { added: number; changed: number; removed: number };
export type SnapshotResult = {
  privateCommit: string;
  publicCommit?: string;
  exportedFiles: number;
  files: FileCounts;
  unchanged?: boolean;
  dryRun?: boolean;
};
class SnapshotError extends Error {}
export class SnapshotLeaks extends SnapshotError {
  constructor(readonly findings: Finding[], readonly exportedFiles: number) {
    super("Snapshot refused: leak findings.");
  }
}

function git(root: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const scopedEnv = { ...env };
  // Inherited Git selectors must never redirect output operations into the live checkout.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete scopedEnv[name];
  try {
    // A destination hook could push on commit. Disable hooks for this invocation only.
    return execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { env: scopedEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
  } catch { throw new SnapshotError("Git operation failed; check the commit and repository state."); }
}
function expand(path: string): string { return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path; }
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return join(canonical(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
}
function inside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
function listFiles(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(root, path) : [path];
  });
}

/** Publishes only an immutable tracked tree. No remote setup, push, or Git configuration writes. */
export function publishSnapshot(options: SnapshotOptions): SnapshotResult {
  const source = realpathSync(options.sourceRoot ?? resolve(import.meta.dir, ".."));
  const dataDir = resolve(expand(options.dataDir ?? process.env.DESK_DATA_DIR ?? join(homedir(), ".oml-desk")));
  let defaults: { dir?: string; author?: string } = {};
  if (!options.out || !options.author) {
    try { defaults = JSON.parse(readFileSync(join(dataDir, "private", "publish.json"), "utf8")); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new SnapshotError("Cannot read private publish.json; expected an object with dir and author.");
    }
    if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) throw new SnapshotError("Private publish.json must be an object with dir and author.");
  }
  const outArg = options.out ?? defaults.dir, author = options.author ?? defaults.author;
  if (typeof outArg !== "string" || !outArg.trim()) throw new SnapshotError("Set --out or dir in the private publish.json.");
  if (typeof author !== "string" || !author.trim()) throw new SnapshotError("Set --author or author in the private publish.json.");
  const identity = /^([^<>\r\n]+) <([^<>\s]+@[^<>\s]+)>$/.exec(author);
  if (!identity) throw new SnapshotError('--author must be "Name <email>" on one line.');
  const out = canonical(resolve(expand(outArg)));
  if (inside(source, out) || inside(out, source)) throw new SnapshotError("--out must be outside this checkout and cannot contain it.");
  // A missing private patterns file is normal for a public clone. Other read/parse failures block export.
  const patternsFile = options.patternsFile ?? privatePatternsPath({ ...process.env, DESK_DATA_DIR: dataDir });
  const privateCommit = git(source, ["rev-parse", "--verify", "--end-of-options", `${options.commit ?? "HEAD"}^{commit}`]).trim();
  const message = options.message ?? `Snapshot ${new Date().toISOString().slice(0, 10)}`;
  if (!message.trim() || message.includes("\0")) throw new SnapshotError("Snapshot message must be nonempty text without NUL bytes.");
  const temp = mkdtempSync(join(tmpdir(), "desk-public-snapshot-"));
  try {
    const tree = join(temp, "tree"), archive = join(temp, "snapshot.tar");
    mkdirSync(tree);
    git(source, ["archive", "--format=tar", `--output=${archive}`, privateCommit]);
    try { execFileSync("tar", ["-xf", archive, "-C", tree], { stdio: ["ignore", "pipe", "pipe"] }); }
    catch { throw new SnapshotError("Cannot extract snapshot archive."); }
    const exported = listFiles(tree);
    if (exported.some(file => file.split("/").includes(".git"))) throw new SnapshotError("Export contains a reserved .git path.");
    const findings = [...scanFiles(tree, exported, { patternsFile, dataDir }), ...scanText(message, "[commit-message]", { patternsFile, dataDir, root: tree })];
    if (findings.length) throw new SnapshotLeaks(findings, exported.length);
    const result: SnapshotResult = { privateCommit, exportedFiles: exported.length, files: { added: 0, changed: 0, removed: 0 } };
    if (options.dryRun) return { ...result, dryRun: true };

    if (existsSync(out) && (!lstatSync(out).isDirectory() || lstatSync(out).isSymbolicLink())) throw new SnapshotError("--out must be a directory.");
    if (!existsSync(join(out, ".git"))) {
      if (existsSync(out) && readdirSync(out).length) throw new SnapshotError("Refusing a nonempty output directory that is not a Git repository.");
      mkdirSync(out, { recursive: true });
      git(out, ["init", "-b", "main"]);
    } else if (!lstatSync(join(out, ".git")).isDirectory() || lstatSync(join(out, ".git")).isSymbolicLink()) {
      throw new SnapshotError("Output must be a standalone repository with a .git directory.");
    }
    if (realpathSync(git(out, ["rev-parse", "--show-toplevel"]).trim()) !== out) throw new SnapshotError("Output must be a repository root.");
    for (const name of readdirSync(out)) if (name !== ".git") rmSync(join(out, name), { recursive: true, force: true });
    for (const name of readdirSync(tree)) cpSync(join(tree, name), join(out, name), { recursive: true, verbatimSymlinks: true });
    // Force inclusion of every archived file, even if a tracked .gitignore now ignores it.
    git(out, ["add", "--all", "--force", "--", "."]);
    const changes = git(out, ["diff", "--cached", "--name-status", "--no-renames", "-z"]).split("\0");
    for (let i = 0; i + 1 < changes.length; i += 2) {
      if (changes[i] === "A") result.files.added++;
      else if (changes[i] === "D") result.files.removed++;
      else result.files.changed++;
    }
    if (!result.files.added && !result.files.changed && !result.files.removed) return { ...result, unchanged: true };
    const env = { ...process.env, GIT_AUTHOR_NAME: identity[1]!.trim(), GIT_AUTHOR_EMAIL: identity[2]!,
      GIT_COMMITTER_NAME: identity[1]!.trim(), GIT_COMMITTER_EMAIL: identity[2]! };
    const messageFile = join(temp, "message.txt"); writeFileSync(messageFile, message);
    git(out, ["commit", "--no-gpg-sign", "--file", messageFile], env);
    result.publicCommit = git(out, ["rev-parse", "HEAD"]).trim();
    try {
      const privateDir = join(dataDir, "private"); mkdirSync(privateDir, { recursive: true });
      appendFileSync(join(privateDir, "publish-log.jsonl"), JSON.stringify({ at: new Date().toISOString(), privateCommit,
        publicCommit: result.publicCommit, files: result.files }) + "\n", { mode: 0o600 });
    } catch { throw new SnapshotError(`Public commit ${result.publicCommit.slice(0, 8)} created, but the private publication log could not be written.`); }
    return result;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function parseArgs(args: string[]): SnapshotOptions {
  const options: SnapshotOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") { options.dryRun = true; continue; }
    const field = ({ "--commit": "commit", "--out": "out", "--author": "author", "--message": "message" } as const)[arg as "--commit"];
    if (!field || !args[i + 1] || args[i + 1]!.startsWith("--")) throw new SnapshotError("Use --commit, --out, --author, --message and/or --dry-run; value arguments require a value.");
    options[field] = args[++i]!;
  }
  return options;
}

if (import.meta.main) {
  try {
    const result = publishSnapshot(parseArgs(process.argv.slice(2)));
    if (result.dryRun) console.log(`Dry run: 0 findings; ${result.exportedFiles} exported files.`);
    else if (result.unchanged) console.log(`Nothing changed; ${result.exportedFiles} exported files.`);
    else console.log(`Public commit ${result.publicCommit!.slice(0, 8)}: ${result.files.added} added, ${result.files.changed} changed, ${result.files.removed} removed.`);
  } catch (error) {
    if (error instanceof SnapshotLeaks) {
      console.error(`Snapshot refused: ${error.findings.length} findings; ${error.exportedFiles} exported files.`);
      for (const finding of error.findings) console.error(`${finding.path}:${finding.line} ${finding.rule}`);
    } else console.error(error instanceof SnapshotError ? error.message : "Snapshot failed; no private error details are printed.");
    process.exitCode = 1;
  }
}
