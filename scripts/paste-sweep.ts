import { closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import * as z from "zod/v4";
import { config, deskTimeZone } from "../src/config";
import { installedCoploraCall } from "../src/coplora-client";
import { safeRoot } from "../src/idea-journal";
import { watchTriageLink } from "../src/level-notify";
import { createPasteSource, extractPastes } from "../src/paste-sweep-source";
import { sweepPastes } from "../src/paste-sweep";

function fromDate(value: string) {
  const date = z.iso.date().parse(value), at = Date.parse(date);
  const zone = new Intl.DateTimeFormat("en", { timeZone: deskTimeZone(), timeZoneName: "longOffset" })
    .formatToParts(at).find(part => part.type === "timeZoneName")!.value;
  return Date.parse(`${date}T00:00:00${zone === "GMT" ? "Z" : zone.slice(3)}`);
}

try {
  const args = process.argv.slice(2), locked = args[0] === "--lock-held";
  if (locked) args.shift();
  const { values } = parseArgs({ args, options: { since: { type: "string" }, "max-model-calls": { type: "string" } } });
  const since = values.since === undefined ? undefined : fromDate(values.since);
  if (since !== undefined && (since < 0 || since > Date.now())) throw new Error();
  const cap = values["max-model-calls"];
  const maxModelCalls = cap === undefined ? undefined : Number(cap);
  if (cap !== undefined && (since === undefined || !/^[1-9]\d*$/.test(cap) || !Number.isSafeInteger(maxModelCalls))) throw new Error();
  const cfg = config(), root = safeRoot(cfg.dataDir);
  if (!locked) {
    const lock = join(root, "paste-sweep.lock");
    closeSync(openSync(lock, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600));
    const worker = Bun.spawn(["flock", "-n", "-E", "75", lock, process.execPath, import.meta.path, "--lock-held", ...args],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const exit = await worker.exited;
    if (exit === 75) process.stdout.write("An owner paste sweep is already running.\n");
    else process.exitCode = exit;
  } else {
    // Historical Claude conversations can take longer to project than an hourly read.
    const source = since === undefined ? createPasteSource() : createPasteSource(installedCoploraCall({ timeoutMs: 120_000 }));
    const status = await sweepPastes({
      root, lead: watchTriageLink(cfg), since, maxModelCalls: maxModelCalls ?? cfg.pasteSweep?.maxModelCalls,
      source, extract: extractPastes,
    }, AbortSignal.timeout(60 * 60_000));
    const { errors, ...counts } = status;
    process.stdout.write(JSON.stringify({ ...counts, errors: errors.length, stages: [...new Set(errors.map(error => error.stage))] }) + "\n");
    if (errors.length) process.exitCode = 1;
  }
} catch {
  process.stderr.write("Owner paste sweep did not start. Usage: bun scripts/paste-sweep.ts [--since YYYY-MM-DD [--max-model-calls N]]\n");
  process.exitCode = 1;
}
