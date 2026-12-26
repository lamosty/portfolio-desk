import { z } from "zod";
import { mixesReportedAndAdjusted, multipleAboveCap, multipleCapPct, returnBases, salesWithoutMarginAndMultiple } from "./return-parts";

const oneLine = (max: number) => z.string().min(1).max(max).refine(v => !!v.trim() && !/[\r\n]/.test(v), "Expected a nonempty single line");
export const noteBodyLimit = 100_000;
export const noteBodySchema = z.string().max(noteBodyLimit, {
  error: issue => `Note body has ${typeof issue.input === "string" ? issue.input.length : "unknown"} characters; limit is ${noteBodyLimit} characters.`,
});
export const verdictTagSchema = z.enum(["needs-you", "plan-changed", "you-did", "changes-nothing", "done"]);
export type VerdictTag = z.infer<typeof verdictTagSchema>;
export const bookImpactSchema = z.enum(["none", "plan", "needs-you"]);
export const headlineSchema = oneLine(300);
export const betCardChoiceSchema = z.object({ cardAt: z.iso.datetime({ offset: true }),
  symbol: z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/),
  choice: z.enum(["bought", "skipped", "pending"]), choiceAt: z.iso.datetime({ offset: true }),
}).strict();
export type BetCardChoice = z.infer<typeof betCardChoiceSchema>;
export const xItemsSchema = z.array(z.object({
  handle: z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/),
  record: oneLine(500), said: oneLine(500), verdict: oneLine(500), tag: verdictTagSchema,
  symbol: z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/).optional(),
}).strict()).max(100);
const calendarDate = z.iso.date();
/** Research inputs only. Returns are to the stated horizon, never inferred from prices.
 * Each part's basis says what its number is built on, so the ladder compares like
 * with like; only a "scenario" part counts as the view's downside case. */
const returnBasisSchema = z.enum(returnBases);
const instrumentKindSchema = z.enum(["cash", "equity"]);
type LadderInstrument = { symbol: string; instrumentKind?: z.infer<typeof instrumentKindSchema> };
// Unlabelled CASH views predate equity/cash identity and describe the cash balance.
export const ladderInstrumentKind = (view: LadderInstrument) => view.instrumentKind ?? (view.symbol === "CASH" ? "cash" : "equity");
export const ladderViewKey = (view: LadderInstrument) => `${ladderInstrumentKind(view)}:${view.symbol}`;
const validCashSymbol = (v: LadderInstrument) => v.instrumentKind !== "cash" || v.symbol === "CASH";
const ladderViewObject = <P extends z.ZodType>(part: P) => z.object({
  symbol: z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/),
  instrumentKind: instrumentKindSchema.optional(),
  expectedReturnPct: z.number().finite(), horizon: calendarDate,
  lossAtExitPct: z.number().finite().nonnegative(), evidenceDate: calendarDate,
  returnParts: z.array(part).min(1).max(6),
  lossKind: z.enum(["exit", "scenario"]), lossPrice: z.number().finite().positive().optional(),
}).strict();
const ladderViewFields = ladderViewObject(z.object({ label: oneLine(100), pct: z.number().finite(), basis: returnBasisSchema }).strict());
// Saved parts from before basis tags stay readable.
const ladderViewReadFields = ladderViewObject(z.object({ label: oneLine(100), pct: z.number().finite(), basis: returnBasisSchema.optional() }).strict());
const validHorizon = (v: { horizon: string; evidenceDate: string }) => v.horizon >= v.evidenceDate;
const validLoss = (v: LadderInstrument & { lossAtExitPct: number }) => v.lossAtExitPct > 0 || ladderInstrumentKind(v) === "cash";
// Decimal inputs can round just beyond the exact half-point boundary in binary arithmetic.
const validReturnParts = (v: { expectedReturnPct: number; returnParts?: { pct: number }[] }) =>
  v.returnParts === undefined || Math.abs(v.returnParts.reduce((sum, part) => sum + part.pct, 0) - v.expectedReturnPct) <= 0.5 + 1e-9;
export const ladderViewSchema = ladderViewFields.refine(validHorizon, "Horizon must be on or after evidenceDate")
  .refine(validCashSymbol, "Cash-balance views use symbol CASH")
  .refine(validLoss, "lossAtExitPct must be positive except for a cash-balance view, which may be zero")
  .refine(validReturnParts, "Return parts must sum to expectedReturnPct within 0.5 percentage points")
  .refine(v => !salesWithoutMarginAndMultiple(v.returnParts), "A sales-growth part (basis sales) needs a margin part and a multiple part in the same view, labelled with the words margin and multiple")
  .refine(v => !multipleAboveCap(v.returnParts), `A multiple part (labelled multiple, valuation, rerating, P/E or EV/sales) may add at most ${multipleCapPct} percentage points`)
  .refine(v => !mixesReportedAndAdjusted(v.returnParts), "Earnings parts must not mix reported and adjusted bases");
// Saved research stays readable as written; the ladder labels, clips or leaves
// unranked what the write rules would now refuse.
export const ladderViewReadSchema = ladderViewReadFields.partial({ returnParts: true, lossKind: true })
  .refine(validHorizon, "Horizon must be on or after evidenceDate")
  .refine(validCashSymbol, "Cash-balance views use symbol CASH")
  .refine(validLoss, "lossAtExitPct must be positive except for a cash-balance view, which may be zero")
  .refine(validReturnParts, "Return parts must sum to expectedReturnPct within 0.5 percentage points");
export type LadderView = z.infer<typeof ladderViewReadSchema>;
/** An analyst withdraws an earlier estimate explicitly; the ladder never falls back to it. */
export const ladderWithdrawalSchema = z.object({ symbol: z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/), instrumentKind: instrumentKindSchema.optional(), status: z.literal("withdrawn"), reason: oneLine(200) }).strict()
  .refine(validCashSymbol, "Cash-balance views use symbol CASH");
export type LadderWithdrawal = z.infer<typeof ladderWithdrawalSchema>;
export const isLadderWithdrawal = (v: LadderView | LadderWithdrawal): v is LadderWithdrawal => "status" in v && v.status === "withdrawn";
const ladderEntryWriteSchema = z.union([ladderViewSchema, ladderWithdrawalSchema]);
const ladderEntryReadSchema = z.union([ladderViewReadSchema, ladderWithdrawalSchema]);
const uniqueSymbols = (views: { symbol: string }[]) => new Set(views.map(v => v.symbol)).size === views.length;
export const ladderViewWriteSchema = z.union([ladderEntryWriteSchema,
  z.array(ladderEntryWriteSchema).min(1).max(12).refine(uniqueSymbols, "Each ladder view must have a unique symbol")]);
export const ladderViewOrWithdrawalReadSchema = z.union([ladderEntryReadSchema,
  z.array(ladderEntryReadSchema).min(1).max(12).refine(uniqueSymbols, "Each ladder view must have a unique symbol")]);
export const noteSiteFieldsSchema = z.object({ bookImpact: bookImpactSchema.optional(), headline: headlineSchema.optional(), xItems: xItemsSchema.optional(), betCardChoice: betCardChoiceSchema.optional(), ladderView: ladderViewWriteSchema.optional() });
export const noteSiteFieldsReadSchema = noteSiteFieldsSchema.extend({ ladderView: ladderViewOrWithdrawalReadSchema.optional() });
export type NoteSiteFields = z.infer<typeof noteSiteFieldsReadSchema>;

/** Hand-edited or older frontmatter may lack these fields. A malformed optional
 * field is omitted individually, without hiding the note or exposing parser input. */
export function readNoteSiteFields(meta: Record<string, unknown>): NoteSiteFields {
  const result: NoteSiteFields = {};
  for (const key of ["bookImpact", "headline", "xItems", "betCardChoice", "ladderView"] as const) {
    if (meta[key] === undefined) continue;
    const parsed = noteSiteFieldsReadSchema.shape[key].safeParse(meta[key]);
    if (parsed.success) Object.assign(result, { [key]: parsed.data });
  }
  return result;
}
