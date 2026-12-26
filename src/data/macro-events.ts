// The macro read's world events as a machine record, so the site can show what landed in the
// last day and what is coming in the next seven without parsing the note's prose. The note keeps
// the readable "Events" section; this file holds the same list in fields. scripts/macro-events.ts
// validates and saves it; the site only reads it.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";

// A time with its zone offset, so a reader never guesses the zone.
const instant = z.iso.datetime({ offset: true });
const https = z.url({ protocol: /^https$/ });
// Odds are percents; 0 and 100 are certainty, which no listed outcome is.
const odds = z.number().min(1).max(99);

const outcome = z.object({
  text: z.string().trim().min(1).max(200),
  odds,
  oddsBy: z.enum(["market", "desk"]),
  oddsSource: z.string().trim().min(1).max(120).optional(),
}).strict().refine(o => o.oddsBy !== "market" || o.oddsSource !== undefined, { message: "market odds name their source in oddsSource" });

const event = z.object({
  // Kept from one read to the next, so the same event moves from coming to landed under one id.
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/, "id is lowercase letters, digits and dashes"),
  title: z.string().trim().min(1).max(120),
  atCet: instant,
  // True when only the day is known (results with no stated time, say); atCet is then that day's midnight.
  allDay: z.boolean().optional(),
  status: z.enum(["landed", "coming"]),
  outcomes: z.array(outcome).min(1).max(3),
  // confirmed: false means only a report so far (state media, a post, the press) with no primary
  // text yet; the site marks such an outcome unconfirmed from this field, never from the outcome's
  // words. Optional because older saved lists lack it; the read sets it on every one.
  landed: z.object({ outcome: z.string().trim().min(1).max(300), source: https, at: instant, confirmed: z.boolean().optional() }).strict().optional(),
  // Symbols of the holdings any outcome touches; empty for an event that moves the market as a whole.
  holdings: z.array(z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,11}$/)).max(20),
  // Percent of the portfolio held in those holdings.
  shareOfPortfolio: z.number().min(0).max(100),
  // Where the date and time come from.
  source: https,
}).strict().superRefine((e, ctx) => {
  if (e.status === "landed" && !e.landed) ctx.addIssue({ code: "custom", message: "a landed event says what landed in landed" });
  if (e.status === "coming" && e.landed) ctx.addIssue({ code: "custom", message: "a coming event has no landed part" });
  if (e.status === "coming") {
    if (e.outcomes.length < 2) ctx.addIssue({ code: "custom", message: "a coming event lists two or three outcomes" });
    // The outcomes of a coming event exclude each other and cover it, so the page's odds add up.
    const sum = e.outcomes.reduce((s, o) => s + o.odds, 0);
    if (sum < 95 || sum > 105) ctx.addIssue({ code: "custom", message: `outcome odds add to ${sum}, not about 100` });
  }
});

export const macroEventsInput = z.object({
  slot: z.enum(["close", "data"]),
  date: z.iso.date(),
  note: z.string().trim().min(1).max(200),
  events: z.array(event).max(12),
}).strict().superRefine((input, ctx) => {
  const ids = input.events.map(e => e.id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "event ids repeat" });
  for (const status of ["landed", "coming"] as const) {
    if (input.events.filter(e => e.status === status).length > 6) ctx.addIssue({ code: "custom", message: `more than six ${status} events` });
  }
});

export type MacroEventsInput = z.infer<typeof macroEventsInput>;
export type MacroEvent = MacroEventsInput["events"][number];
export type MacroEventsFile = MacroEventsInput & { version: 1; savedAt: string };

export const macroEventsDir = (dataDir = config().dataDir) => join(dataDir, "macro-read");
export const macroEventsPath = (dataDir = config().dataDir) => join(macroEventsDir(dataDir), "events.json");

/** Problems with an input, each with its field path; an empty list means it is valid. */
export function checkMacroEvents(input: unknown): { value?: MacroEventsInput; errors: string[] } {
  const parsed = macroEventsInput.safeParse(input);
  if (parsed.success) return { value: parsed.data, errors: [] };
  return { errors: parsed.error.issues.map(i => `${i.path.length ? i.path.join(".") + ": " : ""}${i.message}`) };
}

/** The newest saved list, or null when none is saved or the file does not read cleanly. */
export function readMacroEvents(dataDir = config().dataDir): MacroEventsFile | null {
  const path = macroEventsPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const { version, savedAt, ...rest } = JSON.parse(readFileSync(path, "utf8"));
    if (version !== 1 || !z.iso.datetime().safeParse(savedAt).success) return null;
    const parsed = macroEventsInput.safeParse(rest);
    return parsed.success ? { version: 1, savedAt, ...parsed.data } : null;
  } catch { return null; }
}

// The data slot runs before the close slot on the same day.
const order = (f: { date: string; slot: string }) => `${f.date} ${f.slot === "close" ? 1 : 0}`;

function writePrivate(path: string, text: string) {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

/** Saves the list for its slot and day, and as the newest list unless a later slot is already
 * saved (a late rerun of an earlier slot never replaces a newer list). */
export function saveMacroEvents(input: MacroEventsInput, dataDir = config().dataDir, now = new Date()): { path: string; latest: boolean } {
  const dir = macroEventsDir(dataDir), history = join(dir, "history");
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const file: MacroEventsFile = { version: 1, savedAt: now.toISOString(), ...input };
  const text = JSON.stringify(file, null, 2) + "\n";
  writePrivate(join(history, `${input.date}-${input.slot}.json`), text);
  const current = readMacroEvents(dataDir);
  const latest = !current || order(current) <= order(input);
  if (latest) writePrivate(macroEventsPath(dataDir), text);
  return { path: macroEventsPath(dataDir), latest };
}
