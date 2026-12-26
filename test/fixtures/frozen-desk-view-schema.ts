/**
 * FROZEN FOR ROLLBACK COMPATIBILITY — DO NOT RELAX OR EXTEND.
 *
 * Verbatim copy of the desk-view.json Zod schemas in `src/desk-view.ts` from
 * before the Book was retired. Every writer (migrate, desk-view-write, and
 * Angles applyDeskViewChanges) must emit JSON that parses cleanly under these
 * exact strict schemas, so rolling back to that release keeps desk-view.json
 * readable through resolveDeskViewAuthority.
 */
import { z } from "zod";

const validDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; } catch { return false; }
}, "Invalid calendar date");
const validIso = z.string().refine(s => Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(s), "Invalid timestamp");
const symbolText = z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/);
const shortLine = (max = 240) => z.string().min(1).max(max).refine(s => !/[\r\n]/.test(s), "Must be one line");

export const frozenDeskViewHoldingSchema = z.object({
  symbol: symbolText,
  stance: z.enum(["hold", "add", "trim"]),
  test: shortLine(260).optional(),
  testDate: validDate.optional(),
}).strict();

export const frozenDeskViewSignSchema = z.object({
  id: shortLine(64),
  on: z.boolean(),
  summary: shortLine(240),
  symbols: z.array(symbolText).min(1).max(60),
  updatedAt: validDate,
  name: shortLine(120).optional(),
  since: validDate.optional(),
  tripped: shortLine(260).optional(),
  clears: shortLine(260).optional(),
  source: shortLine(260).optional(),
}).strict();

export const frozenDeskViewOutsideSchema = z.object({
  id: shortLine(96),
  kind: z.enum(["date", "event", "results"]).optional(),
  date: validDate.optional(),
  from: validDate.optional(),
  to: validDate.optional(),
  title: shortLine(180),
  who: shortLine(120).optional(),
  what: shortLine(200).optional(),
  status: z.enum(["confirmed", "expected", "window"]).optional(),
  symbol: symbolText.optional(),
  symbols: z.array(symbolText).min(1).max(30).optional(),
  bears: z.array(symbolText).min(1).max(20).optional(),
  bet: shortLine(64).optional(),
  source: z.string().url(),
  read: validDate,
}).strict().superRefine((o, ctx) => {
  if (!(o.bears !== undefined && o.bears.length > 0) && !o.bet) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside date must name bears[] or bet" });
  }
  if (o.kind === "results") {
    if (!o.symbol && !o.symbols?.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside results entry must include symbol or symbols[]" });
  } else if (!o.date && !(o.from && o.to && o.from <= o.to)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside date entry must include date or valid from..to window" });
  }
});

export const frozenDeskViewResultSchema = z.object({
  asOf: validDate,
  weekPct: z.number().finite(),
  ytdPct: z.number().finite(),
  sp500WeekPct: z.number().finite(),
  sp500YtdPct: z.number().finite(),
  ndxWeekPct: z.number().finite(),
  ndxYtdPct: z.number().finite(),
}).strict();

export const frozenDeskViewSchema = z.object({
  version: z.literal(1),
  updatedAt: validIso,
  view: z.object({
    asOf: validDate,
    risk: shortLine(200),
    fact: shortLine(260),
    nextEuro: shortLine(200),
  }).strict(),
  holdings: z.array(frozenDeskViewHoldingSchema),
  signs: z.array(frozenDeskViewSignSchema),
  outside: z.array(frozenDeskViewOutsideSchema),
  result: frozenDeskViewResultSchema.optional(),
}).strict().superRefine((dv, ctx) => {
  const unique = <T>(name: string, rows: T[], keyOf: (row: T) => string) => {
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const k = keyOf(rows[i]!);
      if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, i], message: `Duplicate ${name} key "${k}".` });
      seen.add(k);
    }
  };
  unique("holdings", dv.holdings, r => r.symbol);
  unique("signs", dv.signs, r => r.id);
  unique("outside", dv.outside, r => r.id);
});
