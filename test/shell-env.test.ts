import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const shellEnv = join(repoRoot, "ops/shell-env.sh");
const runEngine = join(repoRoot, "ops/run-engine.sh");

function which(name: string): string {
  const r = Bun.spawnSync(["bash", "-c", `command -v "$1"`, "_", name], { stdout: "pipe", stderr: "pipe" });
  const path = r.stdout.toString().trim();
  if (r.exitCode !== 0 || !path) throw new Error(`Missing test dependency: ${name}`);
  return path;
}

function linkBins(binDir: string, entries: Record<string, string>) {
  mkdirSync(binDir, { recursive: true });
  for (const [name, target] of Object.entries(entries)) symlinkSync(target, join(binDir, name));
}

function writeExec(file: string, body: string) {
  writeFileSync(file, body, "utf8");
  chmodSync(file, 0o755);
}

test("resolves gtimeout fallback and fails clearly when timeout and flock are missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-shell-env-"));
  try {
    const emptyBin = join(dir, "empty");
    linkBins(emptyBin, { bash: which("bash"), uname: which("uname") });

    const noTimeout = Bun.spawnSync(["bash", "-c", `source "${shellEnv}"; desk_require_timeout`], {
      env: { TMPDIR: process.env.TMPDIR!, PATH: emptyBin, DESK_SKIP_BREW_PATH: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(noTimeout.exitCode).toBe(127);
    expect(noTimeout.stderr.toString()).toContain("gtimeout");
    expect(noTimeout.stderr.toString()).toContain("brew install coreutils");

    const noFlock = Bun.spawnSync(["bash", "-c", `source "${shellEnv}"; desk_require_flock`], {
      env: { TMPDIR: process.env.TMPDIR!, PATH: emptyBin, DESK_SKIP_BREW_PATH: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(noFlock.exitCode).toBe(127);
    expect(noFlock.stderr.toString()).toContain("brew install flock");

    const noSetsid = Bun.spawnSync(["bash", "-c", `source "${shellEnv}"; desk_require_setsid`], {
      env: { TMPDIR: process.env.TMPDIR!, PATH: emptyBin, DESK_SKIP_BREW_PATH: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(noSetsid.exitCode).toBe(127);
    expect(noSetsid.stderr.toString()).toContain("setsid");

    const brewBin = join(dir, "brew");
    linkBins(brewBin, { bash: which("bash"), uname: which("uname"), gtimeout: which("timeout") });
    const withGtimeout = Bun.spawnSync(["bash", "-c", `source "${shellEnv}"; desk_require_timeout; printf '%s' "$DESK_TIMEOUT_BIN"`], {
      env: { TMPDIR: process.env.TMPDIR!, PATH: brewBin, DESK_SKIP_BREW_PATH: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(withGtimeout.exitCode).toBe(0);
    expect(withGtimeout.stdout.toString()).toBe(join(brewBin, "gtimeout"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run-engine.sh isolates process groups and enforces timeout using perl and gtimeout without setsid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-engine-macos-"));
  const macBin = join(dir, "bin");
  const childPidFile = join(dir, "grandchild.pid");
  try {
    linkBins(macBin, {
      bash: which("bash"),
      dirname: which("dirname"),
      gtimeout: which("timeout"),
      perl: which("perl"),
      ps: which("ps"),
      sleep: which("sleep"),
      tr: which("tr"),
      uname: which("uname"),
    });
    const env = { PATH: macBin, DESK_SKIP_BREW_PATH: "1" };

    const groupCheck = Bun.spawnSync([
      "bash", runEngine, "5s", "bash", "-c", 'printf "%s:%s" "$$" "$(ps -o pgid= -p $$ | tr -d " ")"',
    ], { env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
    expect(groupCheck.exitCode, groupCheck.stderr.toString()).toBe(0);
    const [childPid, childPgid] = groupCheck.stdout.toString().trim().split(":").map(Number);
    expect(childPid).toBeGreaterThan(0);
    expect(childPgid).toBeGreaterThan(0);
    expect(childPgid).not.toBe(process.pid);

    const timed = Bun.spawnSync([
      "bash", runEngine, "0.4s", "bash", "-c",
      `trap "" TERM; sleep 30 & printf '%s' "$!" > "${childPidFile}"; wait`,
    ], { env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
    expect(timed.exitCode, timed.stderr.toString()).toBe(124);
    const grandchild = Number(readFileSync(childPidFile, "utf8").trim());
    expect(grandchild).toBeGreaterThan(0);
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(grandchild, 0); await Bun.sleep(25); }
      catch { alive = false; break; }
    }
    expect(alive).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flock helpers handle flock builds lacking -E and -w without confusing busy and command errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-flock-compat-"));
  const realFlock = which("flock");
  const lockFile = join(dir, "test.lock");
  try {
    for (const mode of ["no-e", "no-e-no-w"] as const) {
      const bin = join(dir, mode);
      linkBins(bin, { bash: which("bash"), sleep: which("sleep"), true: which("true"), uname: which("uname") });
      const helpText = mode === "no-e" ? "Usage: flock [-n] [-w secs] fd\n" : "Usage: flock [-n] fd\n";
      const rejectFlag = mode === "no-e" ? '-E|--conflict-exit-code' : '-E|--conflict-exit-code|-w|--timeout|--wait';
      writeExec(join(bin, "flock"), [
        "#!/usr/bin/env bash",
        'for a in "$@"; do',
        '  case "$a" in',
        `    -h|--help) printf '%s' ${JSON.stringify(helpText)}; exit 0 ;;`,
        `    ${rejectFlag}) echo "unsupported flag: $a" >&2; exit 64 ;;`,
        "  esac",
        "done",
        `exec "${realFlock}" "$@"`,
      ].join("\n") + "\n");
      const env = { PATH: bin, DESK_SKIP_BREW_PATH: "1" };

      // Free lock: command's own exit 1 must stay 1, not be rewritten to 75.
      const cmdFail = Bun.spawnSync([
        "bash", "-c", `source "${shellEnv}"; desk_flock_run 1 75 "${lockFile}" bash -c 'exit 1'`,
      ], { env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
      expect(cmdFail.exitCode, cmdFail.stderr.toString()).toBe(1);

      // Hold the real kernel lock while testing both desk_flock_fd and desk_flock_run.
      const holder = Bun.spawn([realFlock, lockFile, "bash", "-c", 'echo READY; read -r _'], {
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      try {
        const reader = holder.stdout.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain("READY");
        reader.releaseLock();

        const busyFd = Bun.spawnSync([
          "bash", "-c", `source "${shellEnv}"; exec 9>"${lockFile}"; desk_flock_fd 9`,
        ], { env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
        expect(busyFd.exitCode, busyFd.stderr.toString()).toBe(75);

        const busyRun = Bun.spawnSync([
          "bash", "-c", `source "${shellEnv}"; desk_flock_run 1 75 "${lockFile}" true`,
        ], { env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
        expect(busyRun.exitCode, busyRun.stderr.toString()).toBe(75);
      } finally {
        holder.stdin.write("\n");
        holder.stdin.end();
        await holder.exited;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collect-bars.sh skips cleanly on overlap with gtimeout and a no-E flock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-collect-macos-"));
  const data = join(dir, "data");
  const logs = join(data, "logs");
  const bin = join(dir, "bin");
  const realFlock = which("flock");
  mkdirSync(logs, { recursive: true });
  try {
    linkBins(bin, {
      bash: which("bash"),
      dirname: which("dirname"),
      gtimeout: which("timeout"),
      mkdir: which("mkdir"),
      tail: which("tail"),
      uname: which("uname"),
    });
    writeExec(join(bin, "flock"), [
      "#!/usr/bin/env bash",
      'for a in "$@"; do case "$a" in -h|--help) echo "Usage: flock [-n] [-w secs] fd"; exit 0 ;; -E) exit 64 ;; esac; done',
      `exec "${realFlock}" "$@"`,
    ].join("\n") + "\n");
    const lockPath = join(logs, "job-collect-bars.lock");
    const holder = Bun.spawn([realFlock, lockPath, "bash", "-c", 'echo READY; read -r _'], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      const reader = holder.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("READY");
      reader.releaseLock();

      const res = Bun.spawnSync(["bash", join(repoRoot, "scripts/collect-bars.sh"), "--dry-run"], {
        env: { TMPDIR: process.env.TMPDIR!, PATH: bin, HOME: dir, DESK_DATA_DIR: data, DESK_SKIP_BREW_PATH: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      expect(res.exitCode, res.stderr.toString()).toBe(0);
      expect(res.stdout.toString()).toContain("skipped because another sweep is already running");
    } finally {
      holder.stdin.write("\n");
      holder.stdin.end();
      await holder.exited;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run-job.sh runs end-to-end with gtimeout, perl setsid fallback and a no-E flock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-runjob-macos-"));
  const data = join(dir, "data");
  const bin = join(dir, "bin");
  const realFlock = which("flock");
  try {
    linkBins(bin, {
      awk: which("awk"),
      bash: which("bash"),
      bun: process.execPath,
      cat: which("cat"),
      date: which("date"),
      dirname: which("dirname"),
      env: which("env"),
      gtimeout: which("timeout"),
      mkdir: which("mkdir"),
      mktemp: which("mktemp"),
      perl: which("perl"),
      rm: which("rm"),
      sleep: which("sleep"),
      tr: which("tr"),
      uname: which("uname"),
    });
    writeExec(join(bin, "flock"), [
      "#!/usr/bin/env bash",
      'for a in "$@"; do case "$a" in -h|--help) echo "Usage: flock [-n] [-w secs] fd"; exit 0 ;; -E) exit 64 ;; esac; done',
      `exec "${realFlock}" "$@"`,
    ].join("\n") + "\n");
    writeExec(join(bin, "claude"), '#!/usr/bin/env bash\necho "OK"\n');

    const res = Bun.spawnSync(["bash", join(repoRoot, "scripts/run-job.sh"), "healthcheck"], {
      env: { TMPDIR: process.env.TMPDIR!,
        PATH: bin,
        HOME: dir,
        DESK_DATA_DIR: data,
        DESK_IBKR_CLIENT_ID: "98",
        DESK_JOB_ENGINE: "claude",
        DESK_SKIP_BREW_PATH: "1",
      },
      stdout: "pipe", stderr: "pipe",
    });
    expect(res.exitCode, res.stderr.toString()).toBe(0);
    expect(res.stdout.toString()).toContain("done:");
    const run = JSON.parse(readFileSync(join(data, "logs/runs.jsonl"), "utf8").trim());
    expect(run.outcome).toBe("ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
