import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { bandFitDate, bandPart, bandPercent } from "../btc-band-notice";
import { readBandLedger } from "./btc-band-state";
import type { BandCurrent } from "../btc-band-runner";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(d => Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d);
const percentile = z.number().gt(0).lt(100);
const fitSchema = z.object({ fitSunday: date.refine(d => new Date(d).getUTCDay() === 0), sundayCloseUSD: z.number().positive().finite(), fittedAt: z.iso.datetime(), weighted: z.literal(false),
  bands: z.array(z.object({ percentile, priceUSD: z.number().positive().finite() })).min(1).refine(rows => new Set(rows.map(r => r.percentile)).size === rows.length) });
const actionSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("none") }),
  z.object({ kind: z.enum(["sale", "buyback"]), percentile, fraction: z.number().positive().finite() })]);
const currentSchema = z.object({ version: z.literal(1), planId: z.string().min(1), fit: fitSchema, action: actionSchema, noticeAt: z.iso.datetime().nullable(), delivery: z.enum(["reserved", "sent", "failed"]).nullable() });

export const BTC_BAND_RULE_DESCRIPTION = "The score sets weekly buying. The band rule sets sales and buybacks.";
function actionText(action: BandCurrent["action"], delivery: BandCurrent["delivery"]) {
  if (action.kind === "none") return "No band sale or buyback this week.";
  const text = action.kind === "sale" ? `Sell ${bandPercent(action.fraction)} of your bitcoin this week.` : `Buy back ${bandPart(action.fraction)} of your sale cash this week.`;
  return text + (delivery === "sent" ? " Reminder sent; you place the trade." : delivery === "reserved" || delivery === "failed" ? " Reminder delivery needs checking; no repeat is sent automatically." : " No reminder has been sent.");
}

/** Saved private state only. Base-currency ledger balances never leave this
 * adapter: every owner-facing cash figure is a share of the dated portfolio. */
export function readBtcBandRuleView(planId: string, valuation: { baseCurrency: string; navBase: number | null; readingAt: string | null }, dataDir = config().dataDir) {
  const dir = join(dataDir, "btc-band-rule"), path = join(dir, "fit.json");
  if (!existsSync(path)) return null;
  try {
    const fit = fitSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    const currentPath = join(dir, "current.json"), current = existsSync(currentPath) ? currentSchema.parse(JSON.parse(readFileSync(currentPath, "utf8"))) : null;
    if (current && current.planId !== planId) return null;
    const ledger = readBandLedger(dir, valuation.baseCurrency);
    const nav = valuation.navBase, valid = ledger.baseCurrency === valuation.baseCurrency && typeof nav === "number" && Number.isFinite(nav) && nav > 0;
    return { fitSunday: fit.fitSunday, fitDateText: bandFitDate(fit.fitSunday), fittedAt: fit.fittedAt, sundayCloseUSD: fit.sundayCloseUSD,
      lines: fit.bands.map(b => ({ ...b, displayUSD: Math.round(b.priceUSD / 500) * 500 })),
      latestAction: current ? { ...current.action, fitSunday: current.fit.fitSunday, dateText: bandFitDate(current.fit.fitSunday), noticeAt: current.noticeAt, delivery: current.delivery, text: actionText(current.action, current.delivery) } : null,
      saleCashPctPortfolio: valid ? Math.round(ledger.saleCashBase / nav * 1000) / 10 : null,
      saleCashAsOf: current?.fit.fittedAt ?? null, portfolioAsOf: valuation.readingAt, rule: BTC_BAND_RULE_DESCRIPTION };
  } catch { throw new Error("Bitcoin band rule: saved fit, action or sale-cash state is invalid."); }
}
