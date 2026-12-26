import { z } from "zod";
import type { Idea } from "./store";
import type { AgreementEvidence } from "./price-watch-model";

const day = z.iso.date();
const currency = z.string().refine(s => Intl.supportedValuesOf("currency").includes(s), "Use an ISO currency.");
export const stageFractionSchema = z.number().finite().positive().max(1);
export const orderIntentSchema = z.object({ kind: z.literal("limit"), side: z.enum(["buy", "sell"]), price: z.number().finite().positive(),
  quantity: z.number().int().positive().safe().optional(), placeAfter: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  currency, unit: z.enum(["share", "option_premium_unit"]), validUntil: day, state: z.enum(["open", "withdrawn"]) }).strict();
export const ownerResponseSchema = z.object({ at: z.iso.datetime({ offset: true }),
  words: z.string().min(1).max(2000).refine(s => !!s.trim(), "Owner words must not be blank."),
  evidence: z.object({ kind: z.enum(["telegram", "note"]), reference: z.string().min(1).max(160), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  termsHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const discussionSchema = z.object({ kind: z.enum(["earnings_question", "sale"]), state: z.enum(["open", "closed"]),
  sourceNote: z.object({ file: z.string().regex(/^[A-Za-z0-9_.-]+\.md$/), revision: z.number().int().positive().safe(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict() }).strict();
export const discussionsSchema = z.array(discussionSchema).max(2).refine(rows => new Set(rows.map(r => r.kind)).size === rows.length, "Discussion kinds must be distinct.");
export type OrderIntent = z.infer<typeof orderIntentSchema>;
export type OwnerResponse = { at: string; words: string; evidence: AgreementEvidence; termsHash: string };
export type Discussion = z.infer<typeof discussionSchema>;
export type PageIdeaMetadata = { stageFraction?: number | null; orderIntent?: OrderIntent | null; ownerResponse?: OwnerResponse; discussions?: Discussion[] };

/** Null is an explicit amendment clear, retained in the journal; canonical economics omit it. */
export function inheritPageMetadata<T extends PageIdeaMetadata>(input: T, previous?: PageIdeaMetadata): T {
  const result = { ...input };
  for (const key of ["stageFraction", "orderIntent", "ownerResponse", "discussions"] as const)
    if (input[key] === undefined && previous?.[key] !== undefined) Object.assign(result, { [key]: previous[key] });
  return result;
}
export function checkPageMetadata(i: Idea, lifetime: { from: string; through: string }) {
  if (i.stageFraction !== undefined && i.stageFraction !== null) {
    stageFractionSchema.parse(i.stageFraction);
    if (!Number.isFinite(i.sizePctNav) || i.sizePctNav! <= 0 || i.sizePctNav! > 100) throw new Error("A stage needs the existing full-plan percentage.");
  }
  if (i.orderIntent !== undefined && i.orderIntent !== null) {
    const order = orderIntentSchema.parse(i.orderIntent);
    if (order.validUntil < lifetime.from || order.validUntil > lifetime.through) throw new Error("Order intent must remain inside the current lifetime.");
    const option = !!i.legs?.length;
    // The existing conditional share quotation and admitted stock-option sources are USD.
    // A generic ISO declaration cannot change their native premium/share currency.
    if ((option || i.entryMin !== undefined || i.entryMax !== undefined) && order.currency !== "USD")
      throw new Error("Order currency is incompatible with the supported current instrument source.");
    const side = option ? i.legs!.length === 1 ? i.legs![0]!.action : undefined
      : /^(buy|add)\b/i.test(i.action) ? "buy" : /^(sell|trim|exit|reduce|cut)\b/i.test(i.action) ? "sell" : undefined;
    if (side !== order.side || order.unit !== (option ? "option_premium_unit" : "share") || option && (!i.expiry || order.validUntil > i.expiry))
      throw new Error("Order intent must match an unambiguous current instrument, side and expiry.");
  }
  if (i.ownerResponse !== undefined) ownerResponseSchema.parse(i.ownerResponse);
  if (i.discussions !== undefined) discussionsSchema.parse(i.discussions);
}

export function responseMatchesCurrentIntent(i: Idea) {
  const r = i.ownerResponse, w = i.watchIdentity;
  return !!r && !!w && ownerResponseSchema.safeParse(r).success && r.termsHash === w.termsHash
    && Date.parse(r.at) >= Date.parse(w.anchorAt) && Date.parse(r.at) <= Date.parse(i.createdAt);
}
