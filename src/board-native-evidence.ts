import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Installation-attested baseline; only newer local metadata can invalidate it.
 * This reads no provider and derives no quota percentages or free-credit claim. */
export type NativeEvidence = { root: string; baselineFile: string; after: string; planType: string; maxFiles?: number; maxBytes?: number };
type Mapping = { evidence: { establishedAt: string }; windows: { limitId: string; minutes: number }[]; nativeEvidence?: NativeEvidence };
const maxEntries = 20000, maxLineBytes = 4_000_000;
const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v));

/** Extract selected object members without decoding or materializing other values.
 * Message, reasoning, tool, instruction and identity values are skipped as bytes.
 * Native records have ordinary JSON objects; malformed metadata fails closed. */
function members(raw: Buffer, wanted: string[]): Record<string, Buffer> {
  let i = 0;
  const space = (c: number | undefined) => c === 32 || c === 9 || c === 10 || c === 13;
  const ws = () => { while (space(raw[i])) i++; };
  const stringEnd = () => {
    if (raw[i++] !== 34) throw new Error();
    while (i < raw.length) {
      const quote = raw.indexOf(34, i); if (quote < 0) throw new Error();
      let slashes = 0;
      for (let at = quote - 1; at >= i && raw[at] === 92; at--) slashes++;
      i = quote + 1;
      if (slashes % 2 === 0) return;
    }
    throw new Error();
  };
  const valueEnd = () => {
    if (raw[i] === 34) { stringEnd(); return; }
    if (raw[i] === 123 || raw[i] === 91) {
      const stack = [raw[i++] === 123 ? 125 : 93];
      while (i < raw.length && stack.length) {
        if (raw[i] === 34) stringEnd();
        else { const c = raw[i++]; if (c === 123 || c === 91) stack.push(c === 123 ? 125 : 93); else if (c === 125 || c === 93) { if (c !== stack.pop()) throw new Error(); } }
      }
      if (stack.length) throw new Error(); return;
    }
    const start = i; while (i < raw.length && raw[i] !== 44 && raw[i] !== 125 && raw[i] !== 93 && !space(raw[i])) i++; if (i === start) throw new Error();
  };
  const result: Record<string, Buffer> = {};
  ws(); if (raw[i++] !== 123) throw new Error(); ws();
  if (raw[i] !== 125) while (i < raw.length) {
    ws(); const keyStart = i; stringEnd(); const key = JSON.parse(raw.subarray(keyStart, i).toString("utf8")); ws(); if (raw[i++] !== 58) throw new Error(); ws();
    const start = i; valueEnd();
    if (wanted.includes(key)) { if (key in result) throw new Error(); result[key] = raw.subarray(start, i); }
    ws(); if (raw[i] === 125) break; if (raw[i++] !== 44) throw new Error();
  }
  if (raw[i++] !== 125) throw new Error(); ws(); if (i !== raw.length) throw new Error();
  return result;
}
const scalar = (raw: Buffer | undefined) => raw === undefined ? undefined : JSON.parse(raw.toString("utf8"));

/** Bounded complete discovery under the explicit sessions root. Any incomplete
 * scan or unproved newer Astra metadata makes applicability unknown. No raw line,
 * path, account, text or native identity is returned or persisted. */
export function checkNewerAstraEvidence(mapping: Mapping, now = Date.now()): { status: "consistent" | "unknown"; reason?: string } {
  try {
    const n = mapping.nativeEvidence, established = Date.parse(mapping.evidence.establishedAt);
    if (!n || !Number.isFinite(established) || !isAbsolute(n.root) || !timestamp(n.after) || Date.parse(n.after) > established || established > now
      || !/^\d{4}\/\d\d\/\d\d\/rollout-[A-Za-z0-9._-]+\.jsonl$/.test(n.baselineFile)
      || !/^[A-Za-z0-9._-]{1,80}$/.test(n.planType)) return { status: "unknown", reason: "native_evidence_unproved" };
    const after = Date.parse(n.after), fileLimit = n.maxFiles ?? 128, byteLimit = n.maxBytes ?? 32_000_000;
    if (!Number.isSafeInteger(fileLimit) || fileLimit < 1 || fileLimit > 1024 || !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > 512_000_000) throw new Error();
    const baseline = join(n.root, n.baselineFile);
    let entries = 0, files = 0, bytes = 0, baselineSeen = false;
    const selected: string[] = [];
    const walk = (dir: string, depth: number) => {
      const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error();
      for (const name of readdirSync(dir)) {
        if (++entries > maxEntries) throw new Error();
        const path = join(dir, name), s = lstatSync(path);
        if (s.isSymbolicLink()) throw new Error();
        if (s.isDirectory()) { if (depth >= 3 || !(depth === 0 ? /^\d{4}$/ : /^\d\d$/).test(name)) throw new Error(); walk(path, depth + 1); }
        else if (s.isFile() && depth === 3 && /^rollout-[^/]+\.jsonl$/.test(name)) {
          if (path !== baseline && Math.max(s.mtimeMs, s.ctimeMs, s.birthtimeMs) < after) continue;
          if (++files > fileLimit || (bytes += s.size) > byteLimit) throw new Error(); selected.push(path);
        } else throw new Error();
      }
    };
    walk(n.root, 0);
    let openedBytes = 0;
    // Reuse fixed carry/read storage across every file; large skipped text must
    // not create a chain of growing temporary buffers before garbage collection.
    const buffer = Buffer.alloc(262144), carry = Buffer.alloc(maxLineBytes);
    for (const file of selected) {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const initial = fstatSync(fd); if (!initial.isFile() || initial.nlink !== 1) throw new Error();
        // Discovery is not an atomic snapshot: a selected file may have grown
        // before open. Charge the actual opened sizes before reading any bytes.
        if ((openedBytes += initial.size) > byteLimit) throw new Error();
        let pending = 0, offset = 0, context: { model?: string; effort?: string; at: number } | undefined;
        const line = (raw: Buffer) => {
          if (!raw.length || raw.every(c => c === 32 || c === 9 || c === 13)) return;
          const record = members(raw, ["timestamp", "type", "payload"]), type = scalar(record.type);
          if (type !== "turn_context" && type !== "event_msg") return;
          const payload = members(record.payload ?? Buffer.alloc(0), type === "turn_context" ? ["model", "effort"] : ["type", "rate_limits"]);
          if (type === "event_msg" && scalar(payload.type) !== "token_count") return;
          const at = scalar(record.timestamp); if (!timestamp(at) || Date.parse(at) > now) throw new Error();
          if (type === "turn_context") {
            const model = scalar(payload.model), effort = scalar(payload.effort);
            if (typeof model !== "string" || !model.trim() || model.length > 160 || typeof effort !== "string" || !effort.trim() || effort.length > 80) throw new Error();
            context = { model, effort, at: Date.parse(at) }; return;
          }
          const baselineObservation = file === baseline && Date.parse(at) === after;
          if (Date.parse(at) <= after && !baselineObservation) return;
          if (!context?.model || context.at > Date.parse(at)) throw new Error();
          if (context.model !== "gpt-6-astra") { if (baselineObservation) throw new Error(); return; }
          if (context.effort !== "xhigh") throw new Error();
          const limits = members(payload.rate_limits ?? Buffer.alloc(0), ["limit_id", "plan_type", "primary", "secondary"]);
          const id = scalar(limits.limit_id), plan = scalar(limits.plan_type);
          // The attested schema has one primary and null secondary. Other shapes
          // need new installation evidence rather than silently dropping windows.
          if (scalar(limits.secondary) !== null || !limits.primary) throw new Error();
          const primary = members(limits.primary, ["window_minutes"]), minutes = scalar(primary.window_minutes);
          if (typeof id !== "string" || !Number.isSafeInteger(minutes) || minutes <= 0 || plan !== n.planType
            || mapping.windows.length !== 1 || mapping.windows[0]?.limitId !== id || mapping.windows[0]?.minutes !== minutes) throw new Error();
          if (baselineObservation) baselineSeen = true;
        };
        while (offset < initial.size) {
          const count = readSync(fd, buffer, 0, Math.min(buffer.length, initial.size - offset), offset); if (!count) throw new Error(); offset += count;
          let start = 0, end: number;
          while ((end = buffer.indexOf(10, start)) >= 0 && end < count) {
            const length = end - start; if (pending + length > maxLineBytes) throw new Error();
            if (pending) { buffer.copy(carry, pending, start, end); line(carry.subarray(0, pending + length)); pending = 0; }
            else line(buffer.subarray(start, end));
            start = end + 1;
          }
          if (pending + count - start > maxLineBytes) throw new Error();
          buffer.copy(carry, pending, start, count); pending += count - start;
        }
        // A partial line or concurrent append cannot establish complete coverage.
        if (pending || fstatSync(fd).size !== initial.size || fstatSync(fd).mtimeMs !== initial.mtimeMs) throw new Error();
      } finally { closeSync(fd); }
    }
    if (!baselineSeen) throw new Error();
    return { status: "consistent" };
  } catch { return { status: "unknown", reason: "native_evidence_incomplete_or_changed" }; }
}
