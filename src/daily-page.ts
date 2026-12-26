import { deskTimeZone } from "./config";
/** Pure sealed-page input. Portfolio money, quantities and account identity never enter this DTO. */
export type SourceRef = { kind: "idea"; decisionId: string } | { kind: "standing_plan"; planId: string };
export type DailyHand = { version: 3; currentDecisionIds: string[]; planId?: string;
  actions?: { source: SourceRef; verb: string; why: string }[]; eventReasons?: { eventId: string; why: string }[] };
export type Check = "checked" | "partial" | "not_checked";
export type PageAction = { source: SourceRef; company: string; sizePct: number; stageFraction?: number; currency: string; price: number | null;
  side: "buy" | "sell"; sizeNote: "of your portfolio" | "set aside"; priceNote: "or lower" | "or higher" | "or better, each" | "Sale at the open; no limit set";
  now: number | null; nowNote: string; observedAt?: string | null; observationBasis?: "trade" | "snapshot" | "close"; proposed: boolean; bookAgreed: boolean; option?: { right: "call" | "put"; strike: number; expiry: string } };
export type WaitingRow = { decisionId: string; name: string; price: number; currency: string; lower: number | null; upper: number;
  status: "proposed" | "agreed"; gate: boolean; hit: boolean; watched: boolean; bookWatched: boolean; bookAgreed: boolean; at: string; basis: "trade" | "snapshot" | "close"; sizePct: number | null; notBefore?: string | null; condition?: string | null };
export type PageRow = { symbol: string; name: string; weightPct: number | null; movePct: number | null; flag: string | null };
export type PurchaseState = "bought" | "size_unknown" | "day_unknown" | "roundtrip_complete" | "roundtrip_partial" | "sales_complete" | "sales_partial"
  | "part" | "none_complete" | "none_partial" | "part_partial" | "no_trades" | "unavailable";
export type PagePlan = { id: string; title: string; column: string; currency: string; week: string | null; amountPct: number | null; pausedSince?: string;
  basePct: number | null; purchaseState: PurchaseState; missingDays: boolean; coveredThrough: string | null; monday: boolean;
  currentPrice: number | null; stepAt: string | null; scoreAt: string | null; currentRow: number | null;
  rows: { rowIndex: number; lower: number | null; upper: number | null; multiplier?: number; instruction?: "review a sale" }[];
  progressPct: number | null; progressAt: string | null };
export type PageDip = { name: string; currency: string; price: number | null; priceAt: string | null; underHighPct: number | null;
  symbol?: string; targetDecisionId?: string; technicalBasis?: "saved_symbol_technicals";
  levels: [number | null, number | null, number | null]; breadth: { points: { date: string; pct: number | null }[];
    currentPct: number | null; covered: number; members: number; minimumFraction?: number; asOf: string | null } | null };
export type PageEvent = { id: string; date: string; time: string | null; title: string; confirmed: boolean; timingLabel?: string };
export type DailyPageData = { asOf: string; accountAt: string | null; accountSource?: "reading" | "statement"; latestBar: string | null; pricesAt: string | null;
  actions: PageAction[]; waiting: WaitingRow[]; dip: PageDip | null; plan: PagePlan | null; holdings: PageRow[]; moveDate: string | null;
  cashPct: number | null; investedPct: number | null; remainderPct: number | null; stripReason: "weight" | "negative" | "sum" | null;
  actionChecks: [Check, Check, Check, Check]; holdingChecks: [Check, Check, Check, Check]; events: PageEvent[]; notices: string[] };
export class HandError extends Error {}
const words = (s: string) => s.trim().split(/\s+/u).filter(Boolean).length;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Use the runtime's ISO currency catalogue rather than a few installation-specific
// currencies. Some codes are also ordinary words; their lowercase prose is ambiguous.
const currencyCodes = new Set([...Intl.supportedValuesOf("currency"), "BTC", "XBT", "ETH", "USDT", "USDC"]);
const ambiguousCodes = new Set(["ALL", "ANG", "BAM", "GEL", "MAD", "TOP", "TRY", "EEK", "SIT", "ATS", "MOP", "SOS", "STD", "BAD", "BEL"]);
const currencyName = /^(?:dollars?|euros?|pounds?|francs?|yen|yuan|renminbi|kron(?:a|e|or|er|ur)|rupees?|rubles?|roubles?|pesos?|reais|real|rand|zloty|złoty|won|dinars?|dirhams?|lira|lire|riyals?|rials?|baht|hryvnias?|kuna|lei|leu|ringgit|forints?|shillings?|kwacha|kina|cedis?|birr|taka|tugriks?|meticals?|pula|quetzals?|lempiras?|cordobas?|bolivars?|bolivianos?|guaranis?|patacas?|rufiyaa|rupiah|dong|som|soms|somoni|manat|lari|lek|leks|lev|leva|denars?|dram|tenge|dobra|nakfa|dalasi|ouguiya|ariary|vatu|tala|paanga|bucks?|quid|cents?|pence|pennies|bitcoin|bitcoins|ether|satoshis?|sats)$/iu;
const numberWord = "(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|trillions?|half|quarters?|dozens?)";
const wordAmount = `(?:a\\s+)?${numberWord}(?:[-\\s]+(?:(?:and|point|a)[-\\s]+)?${numberWord})*(?:\\s+a)?`;
const scaleSuffix = "(?:thousands?|millions?|billions?|trillions?|mm|mn|bn|tn|[kmbt])";
const amount = `(?:[-+−]?\\p{N}(?:[\\p{N},.]|\\s(?=\\p{N}))*(?:\\s*${scaleSuffix})?|${wordAmount})`;
const adjective = "(?:US|U\\.S\\.|Canadian|American|Australian|New Zealand|British|Swiss|Swedish|Norwegian|Danish|Icelandic|Czech|Polish|Hungarian|Japanese|Chinese|Indian|South African|Singapore|Hong Kong|Taiwan|Korean|Russian|Ukrainian|Mexican|Brazilian|Argentine|Turkish|Saudi|UAE)";
const beforeAmount = new RegExp(`(?<![\\p{L}\\p{N}])${amount}(?:\\s+(?:in|of))?\\s*\\(?\\s*(?:${adjective}[-\\s]+)?$`, "iu");
const afterAmount = new RegExp(`^\\s*[:=]?\\s*\\(?\\s*${amount}(?![\\p{L}\\p{N}])`, "iu");

function hasMoneyAmount(input: string): boolean {
  const text = input.normalize("NFKC").replace(/\p{Cf}/gu, "")
    // Separate a scale suffix glued to a code, so 1mCHF retains the CHF unit.
    .replace(/(\p{N})(mm|mn|bn|tn|[kmbt])(?=[A-Z]{3}\b)/giu, "$1$2 ");
  if (/\p{Sc}/u.test(text)) return true;
  for (const match of text.matchAll(/\p{L}+/gu)) {
    const unit = match[0], code = unit.toUpperCase();
    if (!currencyName.test(unit) && !(currencyCodes.has(code) && (!ambiguousCodes.has(code) || unit === code))) continue;
    if (beforeAmount.test(text.slice(0, match.index))) return true;
    const rest = text.slice(match.index! + unit.length), following = afterAmount.exec(rest);
    // Currency discussion and portfolio percentages are valid, including when
    // the currency comes first. An explicit numeric or written money amount isn't.
    if (following && !/^\s*(?:%|percent\b|per\s+cent\b)/iu.test(rest.slice(following[0].length))) return true;
  }
  return false;
}


const CSS = ":root{\n  color-scheme:light dark;\n  --paper:#f4f1ea;--ink:#1b1d21;--mid:#474c57;--dim:#636976;--rule:#d8d3c7;--hold:#878b95;--soft:#e6e1d5;\n  --act:#a85a00;--mark:#f6dfa3;\n  --serif:\"Iowan Old Style\",\"Palatino Linotype\",Palatino,\"Book Antiqua\",Georgia,\"Noto Serif\",serif;\n  --sans:system-ui,-apple-system,\"Segoe UI\",Roboto,\"Helvetica Neue\",Arial,sans-serif;\n}\n@media (prefers-color-scheme:dark){:root{\n  --paper:#101216;--ink:#ece9e2;--mid:#b4b7c0;--dim:#9297a4;--rule:#2a2e37;--hold:#737987;--soft:#1c1f27;\n  --act:#f0b03a;--mark:#4a3a17;\n}}\n*{box-sizing:border-box}\nhtml{-webkit-text-size-adjust:100%}\nbody{margin:0;background:var(--paper);color:var(--ink);font:14px/1.42 var(--sans)}\nmain{max-width:520px;margin:0 auto;padding:14px 16px 32px}\nh1,h2,p,ol,ul,dl,dd,figure{margin:0}\nol,ul{list-style:none;padding:0}\ni,em{font-style:normal}\nsvg{display:block;width:100%;overflow:visible}\nsvg text{font:11px var(--sans);fill:var(--dim)}\n.num{font-variant-numeric:tabular-nums;white-space:nowrap}\n\n.proof{font-size:11px;color:var(--dim);border:1px dashed var(--rule);border-radius:4px;padding:5px 8px}\n.top{display:flex;justify-content:space-between;align-items:baseline;margin-top:16px;font-size:12px;color:var(--dim)}\n.day{font-weight:650;letter-spacing:.07em;text-transform:uppercase;color:var(--mid)}\n\n/* 1. what to do today */\nh1{font:600 29px/1.12 var(--serif);letter-spacing:-.012em;margin-top:6px;text-wrap:balance}\nh1 span{color:var(--dim)}\n.slips{display:grid;gap:12px;margin-top:16px}\n.slips li{border-left:3px solid var(--act);padding:1px 0 2px 12px}\n.what{font-size:15px;color:var(--mid)}\n.what b{font-weight:650;color:var(--ink);font-size:17px;margin-right:4px}\n.slips dl{display:grid;grid-template-columns:1.25fr 1fr 1fr;gap:10px;margin-top:8px}\n.slips dt{font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:var(--dim)}\n.slips dd{font-size:19px;font-weight:650;line-height:1.25;font-variant-numeric:tabular-nums}\n.slips dd span{display:block;font-size:11.5px;font-weight:400;line-height:1.3;color:var(--mid)}\nmark{background:var(--mark);color:inherit;padding:0 4px;margin-left:-4px;border-radius:2px}\n.why{margin-top:7px;font-size:12.5px;color:var(--mid)}\n.ask{margin-top:14px;font-size:13px;color:var(--mid)}\n\n/* shared block furniture */\nsection{border-top:1px solid var(--rule);margin-top:22px;padding-top:13px}\nsection.act{border-top:0;margin-top:0;padding-top:0}\nh2{font:650 11px/1.3 var(--sans);letter-spacing:.09em;text-transform:uppercase;color:var(--dim)}\n.answer{font:600 20px/1.2 var(--serif);letter-spacing:-.005em;margin-top:4px;text-wrap:balance}\n.answer .state{color:var(--dim)}\n.answer .state.done{color:var(--ink)}\n.note{margin-top:7px;font-size:12.5px;color:var(--mid)}\n.key{margin-top:8px;font-size:11.5px;line-height:1.4;color:var(--dim)}\n.heads{display:grid;column-gap:8px;margin-top:12px;padding-bottom:3px;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--dim);text-align:right}\nfigure{margin-top:14px}\nfigcaption{font-size:13px;font-weight:600}\n\n/* 2. waiting prices */\n.heads,.bars li{grid-template-columns:minmax(0,1fr) 38px 66px 54px}\n.bars li{display:grid;column-gap:8px;align-items:baseline;padding:7px 0 4px;border-top:1px solid var(--rule);font-size:13.5px}\n.bars li>.num{text-align:right;color:var(--mid)}\n.bars li>.away{color:var(--ink);font-weight:650}\n.bars .co{font-weight:600}\n.bars svg{grid-column:1/-1;height:18px;margin-top:2px}\n.grid{stroke:var(--rule);stroke-width:1}\n.zone{fill:none;stroke:var(--hold);stroke-width:1.5;stroke-dasharray:3 2.5}\n.track{stroke:var(--hold);stroke-width:1.5;stroke-dasharray:1.5 3;stroke-linecap:round}\n.dot{fill:var(--paper);stroke:var(--mid);stroke-width:2}\n.near .dot,.near .zone{stroke:var(--act)}\n.near .away{background:var(--mark);border-radius:2px;padding:0 3px;margin-right:-3px}\n.agreed .zone,.zone.a{fill:var(--hold);stroke:var(--hold);stroke-dasharray:none}\n.agreed .track,.track.a{stroke:var(--hold);stroke-dasharray:none}\n.agreed .dot,.dot.a{fill:var(--mid);stroke:var(--paper)}\n.agreed.near .zone,.hit .zone{fill:var(--act);stroke:var(--act)}\n.agreed.near .track{stroke:var(--act)}\n.agreed.near .dot{fill:var(--act)}\n.hit{background:linear-gradient(var(--mark),var(--mark)) no-repeat 0 0/100% 100%;margin:0 -8px;padding-left:8px!important;padding-right:8px!important;border-radius:3px}\n.hit .dot{fill:var(--ink);stroke:var(--mark)}\n.hit .away{font-weight:700}\n.axis{height:14px;border-top:1px solid var(--rule);padding-top:1px}\n.legend{display:grid;gap:3px;margin-top:8px;font-size:11.5px;color:var(--mid)}\n.legend li{display:flex;align-items:center;gap:8px}\n.legend svg{width:44px;height:16px;flex:none}\n.zone.p,.track.p,.dot.p{}\n\n/* 3. the dip */\n.ruler{height:52px;margin-top:10px}\n.rail{fill:none;stroke:var(--hold);stroke-width:1}\n.b1{fill:var(--act);fill-opacity:.2}.b2{fill:var(--act);fill-opacity:.42}.b3{fill:var(--act);fill-opacity:.78}\n.tick{stroke:var(--ink);stroke-width:1.5}\n.ruler text.num{fill:var(--mid);font-variant-numeric:tabular-nums}\n.now{fill:var(--ink);stroke:var(--paper);stroke-width:2}\n.ruler .nowt{fill:var(--ink);font-weight:650;font-size:12px}\n.levels{margin-top:8px;font-size:12.5px}\n.levels li{display:grid;grid-template-columns:10px 36px 68px minmax(0,1fr);column-gap:8px;align-items:baseline;padding:3px 0}\n.levels i{width:10px;height:10px;border-radius:2px;align-self:center;background:var(--act)}\n.levels i.b1{opacity:.2}.levels i.b2{opacity:.42}.levels i.b3{opacity:.78}\n.levels .lv{font-weight:650}\n.levels .num{color:var(--mid)}.levels .lv{color:var(--ink)}\n.levels .mean{color:var(--mid)}\n.breadth{height:auto;margin-top:8px}\n.half{stroke:var(--hold);stroke-width:1;stroke-dasharray:2 3}\n.floor{stroke:var(--rule);stroke-width:1}\n.area{fill:var(--hold);fill-opacity:.16}\n.line{fill:none;stroke:var(--ink);stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}\n.pk{fill:var(--paper);stroke:var(--ink);stroke-width:1.5}\n.end{fill:var(--ink);stroke:var(--paper);stroke-width:2}\n.breadth .lab{fill:var(--mid)}\n.breadth .big{fill:var(--ink);font-weight:700;font-size:15px}\n.breadth .ax{font-size:10px}\n\n/* 4. bitcoin ladder */\n.heads.lad,.ladder li{grid-template-columns:112px minmax(0,1fr) 52px}\n.heads.lad span:first-child,.heads.lad span:nth-child(2){text-align:left}\n.ladder li{display:grid;column-gap:8px;align-items:center;padding:4px 0;border-top:1px solid var(--rule);font-size:12.5px;color:var(--mid)}\n.ladder svg{height:18px}\n.ladder .amt{text-align:right}\n.step{fill:var(--hold);fill-opacity:.55}\n.nostep{stroke:var(--hold);stroke-width:1.5}\n.ladder .cur{color:var(--ink);font-weight:650;background:var(--soft);margin:0 -8px;padding:6px 8px;border-radius:3px;border-top-color:transparent}\n.ladder .cur+li{border-top-color:transparent}\n.ladder .cur .step{fill:var(--ink);fill-opacity:1}\n.ladder .cur text{fill:var(--ink);font-weight:650}\n.ladder .rng b{display:block;font-weight:650}\n.ladder .rng b::before{content:\"\";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ink);margin-right:5px;vertical-align:1px}\n.goal{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:10px;align-items:center;margin-top:10px;font-size:11.5px;color:var(--dim)}\n.goal svg{height:6px}\n.g0{fill:var(--soft)}.g1{fill:var(--hold)}\n\n/* 5. holdings */\n.strip{height:16px;margin-top:12px}\n.seg{fill:var(--hold);stroke:var(--paper);stroke-width:1.5}\n.cash{fill:var(--soft);stroke:var(--paper);stroke-width:1.5}\n.strip text{fill:var(--mid);font-weight:600;font-variant-numeric:tabular-nums}\n.split{display:flex;justify-content:space-between;margin-top:4px;font-size:11.5px;color:var(--dim)}\n.split b{color:var(--mid);font-weight:600}\n.heads.hd,.rows li{grid-template-columns:minmax(0,1fr) 44px 64px 46px}\n.heads.hd span:nth-child(3){text-align:center}\n.rows li{display:grid;column-gap:8px;align-items:center;padding:3.5px 0;border-top:1px solid var(--rule);font-size:13px}\n.rows .num{text-align:right;color:var(--mid)}\n.rows svg{height:14px}\n.zero{stroke:var(--hold);stroke-width:1}\n.mv{fill:var(--mid)}\n.rows .flag .co{font-weight:650}\n.rows .flag .co::before{content:\"\";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--act);margin-right:6px}\n.rows .flag em{display:block;font-weight:400;font-size:11.5px;color:var(--mid);padding-left:14px}\n.rows .flag .num{color:var(--ink);font-weight:650}\n\n/* 6. dates */\n.dates{margin-top:10px}\n.dates li{display:grid;grid-template-columns:84px minmax(0,1fr);column-gap:12px;padding:6px 0;border-top:1px solid var(--rule);font-size:13px;color:var(--mid)}\n.dates .when b{display:block;color:var(--ink);font-weight:650}\n.dates .when i{display:block;font-size:11px;color:var(--dim);white-space:normal}\n.dates .ev b{color:var(--ink);font-weight:650}\n.dates .ev em{font-size:11px;color:var(--dim);border:1px solid var(--rule);border-radius:3px;padding:0 4px;margin-left:2px}\n\nfooter{border-top:1px solid var(--rule);margin-top:24px;padding-top:10px;font-size:11.5px;line-height:1.45;color:var(--dim)}\nfooter p+p{margin-top:5px}\n.sw{display:inline-block;width:9px;height:9px;border-radius:2px;margin:0 5px 0 0;vertical-align:-1px}\n.sw.act{background:var(--act)}.sw.wait{background:var(--hold);margin-left:4px}\n\n/* specimens */\n.other{margin-top:36px;border:1px dashed var(--rule);border-radius:6px;padding:12px 14px 14px}\n.specs{display:grid;gap:18px;margin-top:12px}\n.tag{font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:var(--dim);margin-bottom:6px}\n.spec .h1{font:600 29px/1.12 var(--serif);letter-spacing:-.012em}\n.spec .sub{margin-top:6px;font-size:13px;color:var(--mid)}\n.answer.sm{font-size:17px;margin-top:12px}\n\n@media (min-width:900px){\n  main{max-width:1040px;padding:28px 36px 56px}\n  h1{font-size:38px}\n  .slips{grid-template-columns:1fr 1fr;column-gap:56px}\n  .cols{columns:2;column-gap:56px}\n  .cols{margin-top:28px}\n  .cols section{break-inside:avoid;margin:0 0 26px}\n  .specs{grid-template-columns:1fr 1fr 1fr;column-gap:32px}\n}\n";

export function pageText(v: unknown, part: string, limit = 30): string {
  if (typeof v !== "string" || !v.trim()) throw new HandError(part + " must be non-empty text.");
  const count = words(v);
  if (count > limit) throw new HandError(part + " has " + count + " words; limit " + limit + ".");
  if (v.length > 2000 || /[<>]|https?:\/\/|www\./iu.test(v)) throw new HandError(part + " must be plain text without links or markup.");
  if (hasMoneyAmount(v)) throw new HandError(part + " contains a money amount; use portfolio shares or percentages.");
  if (/\b[UDF]\d{5,}\b/u.test(v.normalize("NFKC").replace(/\p{Cf}/gu, ""))) throw new HandError(part + " contains an account identifier.");
  return v.trim();
}
const id = (v: unknown, part: string) => {
  if (typeof v !== "string" || !v.trim() || v.length > 160) throw new HandError(part + " must name a bounded source.");
  return v;
};
const keys = (v: Record<string, unknown>, allowed: string[], part: string) => {
  if (Object.keys(v).some(k => !allowed.includes(k))) throw new HandError(part + " has an unknown part.");
};
const sentence = (v: unknown, part: string, limit: number) => {
  const text = pageText(v, part, limit);
  if ((text.match(/[.!?](?=\s|$)/g) ?? []).length > 1) throw new HandError(part + " must be one sentence.");
  return text;
};
export const sourceKey = (s: SourceRef) => s.kind + ":" + (s.kind === "idea" ? s.decisionId : s.planId);
export function validateDailyHand(input: unknown): DailyHand {
  if (!object(input)) throw new HandError("Hand file must be a JSON object.");
  if (input.version !== 3) throw new HandError("Hand file requires version 3; older hand files are not supported.");
  keys(input, ["version", "currentDecisionIds", "planId", "actions", "eventReasons"], "Hand file");
  if (!Array.isArray(input.currentDecisionIds) || input.currentDecisionIds.length > 50) throw new HandError("currentDecisionIds must contain at most 50 sources.");
  const currentDecisionIds = input.currentDecisionIds.map((v, i) => id(v, "currentDecisionIds[" + i + "]"));
  if (new Set(currentDecisionIds).size !== currentDecisionIds.length) throw new HandError("currentDecisionIds must be distinct.");
  const planId = input.planId === undefined ? undefined : id(input.planId, "planId");
  if (planId && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(planId)) throw new HandError("planId must name a configured plan.");
  if (input.actions !== undefined && (!Array.isArray(input.actions) || input.actions.length > 3)) throw new HandError("actions must contain at most 3 annotations.");
  const actions = (input.actions as unknown[] | undefined)?.map((a, i) => {
    const part = "actions[" + i + "]";
    if (!object(a) || !object(a.source)) throw new HandError(part + " must name its source.");
    keys(a, ["source", "verb", "why"], part);
    let source: SourceRef;
    if (a.source.kind === "idea") { keys(a.source, ["kind", "decisionId"], part + ".source"); source = { kind: "idea", decisionId: id(a.source.decisionId, part + ".source") }; }
    else if (a.source.kind === "standing_plan") { keys(a.source, ["kind", "planId"], part + ".source"); source = { kind: "standing_plan", planId: id(a.source.planId, part + ".source") }; }
    else throw new HandError(part + " has an unknown source kind.");
    return { source, verb: pageText(a.verb, part + ".verb", 6), why: sentence(a.why, part + ".why", 22) };
  });
  if (new Set(actions?.map(a => sourceKey(a.source))).size !== (actions?.length ?? 0)) throw new HandError("actions must name distinct sources.");
  if (input.eventReasons !== undefined && (!Array.isArray(input.eventReasons) || input.eventReasons.length > 6)) throw new HandError("eventReasons must contain at most 6 annotations.");
  const eventReasons = (input.eventReasons as unknown[] | undefined)?.map((a, i) => {
    if (!object(a)) throw new HandError("eventReasons[" + i + "] must name its source.");
    keys(a, ["eventId", "why"], "eventReasons[" + i + "]");
    return { eventId: id(a.eventId, "eventReasons[" + i + "].eventId"), why: sentence(a.why, "eventReasons[" + i + "].why", 14) };
  });
  if (new Set(eventReasons?.map(r => r.eventId)).size !== (eventReasons?.length ?? 0)) throw new HandError("eventReasons must name distinct sources.");
  return { version: 3, currentDecisionIds, ...(planId ? { planId } : {}), ...(actions ? { actions } : {}), ...(eventReasons ? { eventReasons } : {}) };
}
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const safe = (s: string, part: string, limit = 30) => esc(pageText(s, part, limit));
const finite = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
const pct = (n: number | null, digits = 1) => finite(n) ? (n < 0 ? "−" : "") + Math.abs(n).toFixed(digits) + "%" : "—";
const signed = (n: number | null) => finite(n) ? (n < 0 ? "−" : "+") + Math.abs(n).toFixed(1) + "%" : "—";
const currency = (n: number | null, c: string) => {
  if (!finite(n) || n <= 0) return "—";
  if (!currencyCodes.has(c) || !/^[A-Z]{3}$/.test(c)) throw new HandError("Structured price currency is unavailable.");
  const sign = ({ USD: "$", EUR: "€", GBP: "£" } as Record<string, string>)[c];
  const value = n.toFixed(2).replace(/\.00$/, "");
  return sign ? sign + value : value + " " + c;
};
const shortDate = (d: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(d.slice(0, 10) + "T12:00:00Z"));
const stamp = (at: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: deskTimeZone() }).format(new Date(at));
const list = (a: string[]) => a.length < 2 ? a[0] ?? "" : a.slice(0, -1).join(", ") + " and " + a.at(-1);
const summary = (n: number) => n === 1 ? "One order to place today." : n === 2 ? "Two orders to place today." : "Three orders to place today.";
const displayStatus = (r: WaitingRow) => r.bookAgreed ? "agreed" : r.status;
const waitingWatchNote = (r: WaitingRow) => displayStatus(r) === "proposed"
  ? r.bookWatched ? "The desk pings you at this price; buying still needs your yes." : "This price needs your agreement."
  : r.watched ? "The desk is watching this agreed price." : r.bookWatched ? "The desk pings you at this agreed price." : "This agreed price is not being watched.";
function actionsHTML(d: DailyPageData, h: DailyHand, today: string) {
  const dangling = (h.actions ?? []).filter(a => !d.actions.some(x => sourceKey(x.source) === sourceKey(a.source)));
  if (dangling.length) throw new HandError("actions has dangling annotations: " + dangling.map(a => sourceKey(a.source)).join(", ") + ". Rendered action sources: " + (d.actions.map(a => sourceKey(a.source)).join(", ") || "none") + ".");
  const n = d.actions.length;
  const nearest = d.waiting.filter(r => !r.gate).toSorted((a, b) => waitingState(a).distance - waitingState(b).distance || Number(displayStatus(b) === "agreed") - Number(displayStatus(a) === "agreed"))[0];
  const event = d.events.find(e => e.date === today);
  const eventTiming = event?.time ? " at " + event.time + " " + deskTimeZone().split("/").at(-1)!.replaceAll("_", " ") : event?.timingLabel ? " " + event.timingLabel.charAt(0).toLowerCase() + event.timingLabel.slice(1) : "";
  const answer = n ? summary(n) : nearest ? safe(nearest.name, "Nearest company", 12) + " is " + waitingState(nearest).distance.toFixed(1) + "% from "
    + (displayStatus(nearest) === "agreed" ? "your agreed " : nearest.bookWatched ? "your alarm at " : "the proposed ") + currency(waitingState(nearest).position === "below" ? nearest.lower : nearest.upper, nearest.currency) + "."
    : event ? "Today: " + safe(event.title + eventTiming, "Today event", 30) + "." : "Nothing to do today.";
  const slips = d.actions.map((a, i) => {
    const annotation = h.actions?.find(x => sourceKey(x.source) === sourceKey(a.source));
    if (!annotation) throw new HandError("actions[" + i + "] needs a matching annotation.");
    const unpricedSale = a.side === "sell" && !a.option && a.priceNote === "Sale at the open; no limit set" && a.price === null;
    if (!finite(a.sizePct) || a.sizePct <= 0 || !unpricedSale && (!finite(a.price) || a.price <= 0)) throw new HandError("Action economics are unavailable.");
    if (/[\p{N}%]/u.test(annotation.verb) || /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|percent|halves|quarters|thirds)\b/i.test(annotation.verb)) throw new HandError("Action annotation supplies structured economics.");
    const fraction = /\bhalf\b/i.test(annotation.verb) ? .5 : /\bquarter\b/i.test(annotation.verb) ? .25 : /\bthird\b/i.test(annotation.verb) ? 1 / 3 : /\bfull\b/i.test(annotation.verb) ? 1 : null;
    if (fraction !== null && a.stageFraction !== fraction) throw new HandError("Action annotation contradicts the structured stage.");
    if (/^(buy|add)\b/i.test(annotation.verb) && a.side !== "buy" || /^(sell|trim|exit|reduce|cut)\b/i.test(annotation.verb) && a.side !== "sell" || /\bhalf\b/i.test(annotation.verb) && a.stageFraction !== .5 || /\bfull\b/i.test(annotation.verb) && a.stageFraction !== 1) throw new HandError("Action annotation contradicts or supplies structured economics.");
    if (a.option && (/\b(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/i.test(annotation.verb)
      || /\bputs?\b/i.test(annotation.verb) && a.option.right !== "put" || /\bcalls?\b/i.test(annotation.verb) && a.option.right !== "call")) throw new HandError("Action annotation contradicts or supplies the structured option.");
    const verb = a.option ? annotation.verb.replace(/\s+(?:puts?|calls?)$/i, "") : annotation.verb;
    const option = a.option ? " " + shortDate(a.option.expiry) + " " + currency(a.option.strike, a.currency) + " " + (a.option.right === "put" ? "puts" : "calls") : "";
    return '<li><p class="what"><b>' + safe(a.company, "Action company", 12) + '</b> ' + esc(verb) + option + '</p><dl><div><dt>size</dt><dd>' + pct(a.sizePct) + '<span>' + a.sizeNote + '</span></dd></div><div><dt>price</dt><dd><mark>' + currency(a.price, a.currency) + '</mark><span>' + a.priceNote + '</span></dd></div><div><dt>now</dt><dd>' + currency(a.now, a.currency) + '<span>' + safe(a.nowNote, "Action observation", 12) + (a.observedAt ? " · " + stamp(a.observedAt) : "") + '</span></dd></div></dl><p class="why">' + esc(annotation.why) + '</p></li>';
  }).join("");
  const near = !n && nearest ? '<p class="note">' + waitingWatchNote(nearest) + ' Price from ' + (nearest.basis === "close" ? "the close of " + shortDate(nearest.at) : stamp(nearest.at)) + '.</p>' : "";
  return '<section class="act" aria-labelledby="h-act"><h1 id="h-act">' + answer + '</h1>' + (n ? '<ol class="slips">' + slips + '</ol>' : near) + (d.actions.some(a => a.proposed && !a.bookAgreed) ? '<p class="ask">Say yes to the ones you want.</p>' : "") + '</section>';
}
export function waitingState(r: WaitingRow) {
  const u = (r.price - r.upper) / r.price * 100;
  const position = r.price > r.upper ? "above" : r.lower !== null && r.price < r.lower ? "below" : "in";
  const distance = position === "above" ? u : position === "below" ? (r.lower! - r.price) / r.price * 100 : 0;
  const status = displayStatus(r);
  const hit = position === "in" && !r.gate && status === "agreed" && r.hit;
  const near = !r.gate && (position === "in" && status === "proposed" || position === "above" && u <= 2);
  const cell = r.gate ? "waits" : position === "above" ? u.toFixed(1) + "%" : position === "below" ? "below" : hit ? "at price" : status === "proposed" ? "in zone" : "waits";
  return { u, position, distance, hit, near, cell };
}
const bx = (u: number) => Math.max(0, Math.min(100, (u + 7) / 26 * 100));
const percent = (n: number) => Math.max(0, Math.min(100, n)).toFixed(2) + "%";
function waitingHTML(rows: WaitingRow[]) {
  if (!rows.length) return "";
  const sorted = rows.toSorted((a, b) => waitingState(a).distance - waitingState(b).distance || Number(displayStatus(b) === "agreed") - Number(displayStatus(a) === "agreed"));
  const allWatched = sorted.every(r => r.watched), noneAgreed = sorted.every(r => displayStatus(r) === "proposed");
  const usable = sorted.filter(r => !r.gate), otherDistances = usable.slice(1).map(r => waitingState(r).distance);
  const heading = usable.length ? usable[0]!.name + " is " + waitingState(usable[0]!).distance.toFixed(1) + "% from its price." + (otherDistances.length ? " The others are " + Math.min(...otherDistances).toFixed(0) + " to " + Math.max(...otherDistances).toFixed(0) + "% away." : "") : "These plans are waiting for their conditions.";
  const body = sorted.map(r => {
    if (r.gate) return '<li class="' + displayStatus(r) + '"><span class="co">' + safe(r.name, "Waiting company", 12) + '<br/><small class="key">Waiting for ' + safe(r.condition ?? (r.notBefore ? shortDate(r.notBefore) : "its condition to be confirmed"), "Waiting condition", 200) + '</small></span><span class="num">' + currency(r.price >= 10 ? Math.round(r.price) : r.price, r.currency) + '</span><span class="num">' + (r.lower === null ? "up to " + currency(r.upper, r.currency) : currency(r.lower, r.currency) + "–" + currency(r.upper, r.currency)) + '</span><span class="num">waits</span></li>';
    const s = waitingState(r), depth = r.lower === null ? 7 : (r.upper - r.lower) / r.price * 100;
    const grid = [0, 5, 10, 15].map(v => '<line class="grid" x1="' + percent(bx(v)) + '" x2="' + percent(bx(v)) + '" y1="0" y2="18"/>').join("");
    const left = bx(-depth), right = bx(0);
    const zone = '<rect class="zone" x="' + percent(left) + '" width="' + percent(right - left) + '" y="4" height="10" rx="2"/>';
    const track = s.position === "above" ? '<line class="track" x1="' + percent(right) + '" x2="' + percent(bx(s.u)) + '" y1="9" y2="9"/>' : "";
    return '<li class="' + displayStatus(r) + (s.near ? " near" : "") + (s.hit ? " hit" : "") + '"><span class="co">' + safe(r.name, "Waiting company", 12) + '<br/><small class="key">' + (r.basis === "close" ? "close " + shortDate(r.at) : stamp(r.at)) + '</small></span><span class="num">' + currency(r.price >= 10 ? Math.round(r.price) : r.price, r.currency) + '</span><span class="num">' + (r.lower === null ? currency(r.upper, r.currency) + " or lower" : currency(r.lower, r.currency) + "–" + (["USD", "EUR", "GBP"].includes(r.currency) ? r.upper.toFixed(2).replace(/\.00$/, "") : currency(r.upper, r.currency))) + '</span><span class="num away">' + s.cell + '</span><svg role="img" aria-label="' + safe(r.name, "Waiting company", 12) + ': ' + s.cell + '">' + grid + zone + track + '<circle class="dot" cx="' + percent(Math.max(1.6, bx(s.u))) + '" cy="9" r="4.5"/></svg></li>';
  }).join("");
  const bookPings = sorted.filter(r => r.bookWatched && (displayStatus(r) === "proposed" || !r.watched));
  const note = noneAgreed ? bookPings.length ? "All are the desk’s proposed buys; you haven’t agreed to any." : "All are the desk’s proposals. None is agreed, so none is watched yet."
    : allWatched ? "The desk checks these agreed prices every hour the US market is open."
    : bookPings.length ? "Agreed prices are solid; proposals are hollow." : "Agreed prices are solid; proposals are hollow. Watching is unavailable for some prices.";
  const pingNotes = bookPings.map(r => '<p class="key">' + safe(r.name, "Waiting company", 12) + ': ' + waitingWatchNote(r) + '</p>').join("");
  const sizes = new Map<number, string[]>();
  for (const r of sorted) if (finite(r.sizePct)) sizes.set(r.sizePct, [...(sizes.get(r.sizePct) ?? []), r.name]);
  const sizing = sizes.size === 1 && [...sizes.values()][0]!.length === sorted.length ? "Each full plan is a position of " + pct([...sizes.keys()][0]!) + " of your portfolio." : sizes.size ? "Full plans: " + [...sizes].map(([size, names]) => list(names) + " " + pct(size)).join("; ") + " of your portfolio." : "";
  const legend = '<ul class="legend"><li><svg aria-hidden="true"><rect class="zone p" x="1" y="3" width="20" height="10" rx="2"/><line class="track p" x1="21" x2="33" y1="8" y2="8"/><circle class="dot p" cx="37" cy="8" r="4.5"/></svg>proposed by the desk' + (bookPings.some(r => displayStatus(r) === "proposed") ? '; buying needs your yes' : ', not watched') + '</li><li><svg aria-hidden="true"><rect class="zone a" x="1" y="3" width="20" height="10" rx="2"/><line class="track a" x1="21" x2="33" y1="8" y2="8"/><circle class="dot a" cx="37" cy="8" r="4.5"/></svg>agreed by you' + (allWatched ? ', watched every hour' : '') + '</li></ul>';
  return '<section class="prices" aria-labelledby="h-prices"><h2 id="h-prices">Your prices</h2><p class="answer">' + safe(heading, "Waiting answer") + '</p><p class="note">' + note + '</p><div class="heads"><span></span><span>now</span><span>buy at</span><span>away</span></div><ol class="bars">' + body + '</ol>' + (usable.length ? '<svg class="axis" aria-hidden="true">' + [0, 5, 10, 15].map(v => '<text x="' + percent(bx(v)) + '" y="10" text-anchor="middle">' + (v === 0 ? "your price" : v + "%") + '</text>').join("") + '</svg>' + legend : '') + (sizing ? '<p class="key">' + safe(sizing, "Waiting caption", 200) + '</p>' : "") + pingNotes + '</section>';
}
export function dipAnswer(price: number | null, levels: PageDip["levels"], breadth: number | null) {
  if (finite(price) && finite(levels[2]) && price <= levels[2]) return "Yes. This is the drop you were waiting for.";
  const index = finite(price) && finite(levels[0]) ? price <= levels[0] ? 1 : 0 : 2, stocks = finite(breadth) ? breadth < 40 ? 0 : 1 : 2;
  return [["Under the index, yes. In the index, not yet.", "No. The index and most stocks are holding.", "In the index, not yet. Under it, the desk cannot tell today."],
    ["Yes: the index has joined.", "Yes: the index has joined.", "In the index, yes. Under it, the desk cannot tell today."],
    ["Under the index, yes. For the index itself, the desk cannot tell today.", "Most stocks are holding. For the index itself, the desk cannot tell today.", "The desk cannot tell today."]][index]![stocks]!;
}
function breadthReading(b: PageDip["breadth"]) {
  if (!b) return null;
  // Only the latest completed, fully covered close; an older point is history, never today's reading.
  return finite(b.currentPct) ? { pct: b.currentPct, date: b.asOf } : null;
}
const closeDate = (d: string) => new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(d.slice(0, 10) + "T12:00:00Z"));
function breadthHTML(b: NonNullable<PageDip["breadth"]>) {
  const reading = breadthReading(b);
  const minimum = finite(b.minimumFraction) ? " A reading needs at least " + pct(b.minimumFraction * 100, 0) + " coverage." : "";
  const points = b.points, valid = points.flatMap((p, i) => finite(p.pct) ? [{ ...p, pct: p.pct, i }] : []);
  const unknown = "How many stocks are above their 50-day average is not known today" + (b.asOf ? ": the newest close the desk has is " + closeDate(b.asOf) + ", with " + b.covered + " of " + b.members + " tracked stocks." : ".");
  if (!valid.length) return '<figure><figcaption>' + unknown + '</figcaption><p class="key">' + b.covered + " of " + b.members + " tracked stocks have the latest window. " + points.length + " dated sessions; the eligible set can change." + minimum + "</p></figure>";
  const high = Math.max(70, ...valid.map(p => p.pct)), low = Math.min(20, ...valid.map(p => p.pct));
  const x = (i: number) => points.length === 1 ? 290 : 4 + i / (points.length - 1) * 286;
  const y = (v: number) => 14 + (high - v) / (high - low) * 78;
  const peak = valid.reduce((a, p) => p.pct > a.pct ? p : a);
  const last = points.at(-1), lines: string[] = []; let run: string[] = [];
  for (let i = 0; i < points.length; i++) { const p = points[i]!; if (!finite(p.pct)) { if (run.length) lines.push(run.join(" ")); run = []; } else run.push(x(i).toFixed(1) + "," + y(p.pct).toFixed(1)); }
  if (run.length) lines.push(run.join(" "));
  return '<figure><figcaption>' + (reading && reading.date ? pct(reading.pct, 0) + " of stocks were above their 50-day average at the " + closeDate(reading.date) + " close." : reading ? pct(reading.pct, 0) + " of stocks are above their 50-day average." : unknown) + '</figcaption><svg class="breadth" viewBox="0 0 328 110" role="img" aria-label="Dated share of tracked stocks above their 50-day average"><line class="half" x1="4" x2="290" y1="' + y(50).toFixed(1) + '" y2="' + y(50).toFixed(1) + '"/><text class="ax" x="290" y="' + (y(50) - 4).toFixed(1) + '" text-anchor="end">half of all stocks</text>' + lines.map(p => { const a = p.split(" "), first = a[0]!.split(",")[0]!, last = a.at(-1)!.split(",")[0]!; return (a.length > 1 ? '<polygon class="area" points="' + first + ',92 ' + p + ' ' + last + ',92"/>' : "") + '<polyline class="line" points="' + p + '"/>'; }).join("") + '<line class="floor" x1="4" x2="290" y1="92" y2="92"/>' + '<circle class="pk" cx="' + x(peak.i).toFixed(1) + '" cy="' + y(peak.pct).toFixed(1) + '" r="3"/><text class="lab" x="' + Math.max(35, Math.min(245, x(peak.i))).toFixed(1) + '" y="' + (y(peak.pct) - 7).toFixed(1) + '" text-anchor="middle">' + pct(peak.pct, 0) + " · " + shortDate(peak.date) + '</text>' + (reading && last && finite(last.pct) ? '<circle class="end" cx="290" cy="' + y(last.pct).toFixed(1) + '" r="4"/><text class="big" x="298" y="' + (y(last.pct) + 4).toFixed(1) + '">' + pct(last.pct, 0) + '</text>' : "") + '<text class="ax" x="4" y="106">' + shortDate(points[0]!.date) + '</text><text class="ax" x="290" y="106" text-anchor="end">' + shortDate(points.at(-1)!.date) + '</text></svg><p class="key">' + b.covered + " of " + b.members + " tracked stocks have the latest window. " + points.length + " dated sessions; the eligible set can change." + minimum + "</p></figure>";
}
function dipHTML(d: PageDip | null) {
  if (!d) return "";
  const levels = d.levels.flatMap((v, i) => finite(v) ? [{ v, i }] : []);
  const chart = d.breadth ? breadthHTML(d.breadth) : "", rulerAvailable = finite(d.price) && levels.length;
  if (!rulerAvailable && !chart) return "";
  let ruler = "", rows = "";
  const explanations = d.targetDecisionId ? ["The 50-day average", "The 200-day average", "The drop you are waiting for"]
    : ["The 50-day average", "The level 5% under the high", "The 200-day average"];
  if (rulerAvailable) {
    const observedHigh = finite(d.underHighPct) && d.underHighPct < 100 ? d.price! / (1 - d.underHighPct / 100) : d.price!;
    const low = Math.min(...levels.map(l => l.v), d.price!) * .99, high = Math.max(...levels.map(l => l.v), d.price!, observedHigh) * 1.01;
    const x = (v: number) => (v - low) / (high - low) * 100;
    const sorted = levels.toSorted((a, b) => a.v - b.v);
    let before = low;
    ruler = sorted.map(l => { const v = '<rect class="b' + (l.i + 1) + '" x="' + percent(x(before)) + '" width="' + percent(x(l.v) - x(before)) + '" y="20" height="12"/>'; before = l.v; return v; }).join("");
    ruler += '<rect class="rail" x=".3%" y="20" width="99.4%" height="12" rx="2"/>' + levels.map(l => '<line class="tick" x1="' + percent(x(l.v)) + '" x2="' + percent(x(l.v)) + '" y1="16" y2="36"/><text class="num" x="' + percent(x(l.v)) + '" y="49" text-anchor="middle">' + currency(l.v, d.currency) + '</text>').join("") + '<circle class="now"' + (finite(d.levels[2]) && d.price! <= d.levels[2] ? ' style="fill:var(--act)"' : '') + ' cx="' + percent(x(d.price!)) + '" cy="26" r="5.5"/><text class="nowt" x="' + percent(x(d.price!)) + '" y="11" text-anchor="middle">now ' + currency(d.price, d.currency) + '</text>';
    ruler = '<figure><figcaption>' + safe(d.name, "Index fund name", 12) + (finite(d.underHighPct) ? " is " + d.underHighPct!.toFixed(1) + "% under its high." : "") + (d.priceAt ? " · close " + shortDate(d.priceAt) : "") + '</figcaption><svg class="ruler" role="img" aria-label="Index fund levels">' + ruler + '</svg></figure>';
    rows = '<ol class="levels">' + levels.map(l => '<li><i class="b' + (l.i + 1) + '"></i><span class="num lv">' + currency(l.v, d.currency) + '</span><span class="num">' + (d.price! <= l.v ? "reached" : ((d.price! - l.v) / d.price! * 100).toFixed(1) + "% lower") + '</span><span class="mean">' + explanations[l.i] + '</span></li>').join("") + '</ol>';
  }
  return '<section class="dip" aria-labelledby="h-dip"><h2 id="h-dip">Is the dip here?</h2><p class="answer">' + dipAnswer(d.price, d.levels, breadthReading(d.breadth)?.pct ?? null) + '</p>' + ruler + rows + chart + '</section>';
}
export const purchaseCopy: Record<PurchaseState, string> = { bought: "Bought.", size_unknown: "A purchase on record; size not worked out yet.",
  day_unknown: "A purchase on record; its day is not known.", roundtrip_complete: "Bought and sold; nothing added.", roundtrip_partial: "Bought and sold on record so far.",
  sales_complete: "Sold; none bought.", sales_partial: "Only a sale on record so far.", part: "Part bought.", none_complete: "Not bought yet.",
  none_partial: "None on record yet.", part_partial: "Part on record so far.", no_trades: "Trades not in yet.", unavailable: "" };
function planHTML(p: PagePlan | null) {
  if (!p) return "";
  if (p.pausedSince) return '<section class="btc" aria-labelledby="h-btc"><h2 id="h-btc">' + safe(p.title, "Plan title", 12) + '</h2><p class="answer">Paused since ' + shortDate(p.pausedSince) + '.</p></section>';
  const heading = '<section class="btc" aria-labelledby="h-btc"><h2 id="h-btc">' + safe(p.title, "Plan title", 12) + '</h2><p class="answer">This week: ' + pct(p.amountPct, 2) + ' of your portfolio.';
  if (!p.rows.some(r => finite(r.lower) || finite(r.upper))) return heading + '</p></section>';
  const label = (m: number | undefined) => m === undefined ? "review a sale" : m === 0 ? "pause" : m === .5 ? "half" : m === 1 ? "the base" : m === 1.5 ? "one and a half times" : m === 2 ? "twice" : m === 3 ? "three times" : m + " times";
  const range = (r: PagePlan["rows"][number]) => r.lower === null && r.upper === null ? "no estimate" : r.lower === null ? "up to " + currency(r.upper, p.currency) : r.upper === null ? "from " + currency(r.lower, p.currency) : currency(r.lower, p.currency) + " to " + currency(r.upper, p.currency);
  const rows = p.rows.toReversed().map(r => {
    const active = r.rowIndex === p.currentRow, m = r.multiplier, width = m ? m / 3 * 62 : 0;
    const bar = m ? '<rect class="step" x="0" y="3" width="' + percent(width) + '" height="12" rx="2"/><text x="' + percent(width) + '" dx="7" y="13">' + label(m) + '</text>' : '<line class="nostep" x1="0" x2="0" y1="2" y2="16"/><text x="0" dx="7" y="13">' + label(m) + '</text>';
    const amount = m === undefined ? "—" : finite(p.basePct) ? pct(p.basePct * m, 2) : "—";
    return '<li' + (active ? ' class="cur"' : "") + '><span class="num rng">' + range(r) + (active && finite(p.currentPrice) ? '<b>now ' + currency(p.currentPrice, p.currency) + '</b>' : "") + '</span><svg aria-hidden="true">' + bar + '</svg><span class="num amt">' + amount + '</span></li>';
  }).join("");
  const active = p.rows.find(r => r.rowIndex === p.currentRow);
  const neighbours = active && finite(p.currentPrice) && p.currentPrice > 0 ? p.rows.filter(r => Math.abs(r.rowIndex - active.rowIndex) === 1).flatMap(r => {
    const edge = r.rowIndex < active.rowIndex ? active.lower ?? r.upper : active.upper ?? r.lower;
    if (!finite(edge) || r.multiplier === undefined) return [];
    const change = (edge / p.currentPrice! - 1) * 100;
    const outcome = r.multiplier === 2 ? "double" : r.multiplier === 1 ? "drop to the base" : r.multiplier === 0 ? "pause" : "be " + label(r.multiplier) + " the base";
    return ["Near " + currency(edge, p.currency) + ", about " + Math.abs(change).toFixed(1) + "% " + (change < 0 ? "lower" : "higher") + ", the week would " + outcome];
  }) : [];
  const caption = p.missingDays ? p.coveredThrough ? "The desk sees your trades through " + shortDate(p.coveredThrough) + "." : "The desk does not have this week's trades in full yet." : "";
  return '<section class="btc" aria-labelledby="h-btc"><h2 id="h-btc">' + safe(p.title, "Plan title", 12) + '</h2><p class="answer">This week: ' + pct(p.amountPct, 2) + ' of your portfolio. <span class="state' + (p.purchaseState === "bought" ? " done" : "") + '">' + purchaseCopy[p.purchaseState] + '</span></p>' + (caption ? '<p class="note">' + caption + '</p>' : "") + (p.rows.length ? '<div class="heads lad"><span>' + safe(p.column, "Plan column", 6) + '</span><span>the week is</span><span>size</span></div><ol class="ladder">' + rows + '</ol><p class="key">' + (p.stepAt ? "Step prices are its estimate from closes to " + shortDate(p.stepAt) + "; " : "") + (p.monday ? "each Monday’s" : "each week’s") + ' size comes from the plan’s own score. A guide, not a deadline.</p>' + (neighbours.length ? '<p class="note">' + neighbours.join('; ') + '.</p>' : '') : "") + (finite(p.progressPct) ? '<div class="goal"><svg aria-hidden="true"><rect class="g0" width="100%" height="6" rx="3"/><rect class="g1" width="' + percent(p.progressPct) + '" height="6" rx="3"/></svg><span>' + pct(p.progressPct, 0) + ' of the way to your goal</span></div>' : "") + '</section>';
}
function moveBar(move: number | null) {
  if (!finite(move)) return '<span></span>';
  const width = Math.min(3, Math.abs(move)) / 3 * 50, x = move < 0 ? 50 - width : 50;
  return '<svg aria-hidden="true"><line class="zero" x1="50%" x2="50%" y1="1" y2="13"/><rect class="mv" x="' + percent(x) + '" y="4" width="' + percent(width) + '" height="6" rx="1"/></svg>';
}
function holdingsHTML(d: DailyPageData) {
  const flags = d.holdings.filter(r => r.flag);
  const answer = flags.length === 1 ? "One holding needs you: " + flags[0]!.name + "." : flags.length === 2 ? "Two holdings need you: " + list(flags.map(r => r.name)) + "." : flags.length ? flags.length + " holdings need you." : "";
  const all = [...d.holdings], remainder = finite(d.remainderPct) && d.remainderPct >= .05 ? d.remainderPct : null;
  let strip = "", x = 0;
  if (!d.stripReason && finite(d.cashPct)) {
    for (const r of all) { strip += '<rect class="seg" x="' + percent(x) + '" width="' + percent(r.weightPct!) + '" y="0" height="16"/>'; x += r.weightPct!; }
    if (remainder !== null) { strip += '<rect class="seg" style="fill-opacity:.45" x="' + percent(x) + '" width="' + percent(remainder) + '" y="0" height="16"/>'; x += remainder; }
    strip += '<rect class="cash" x="' + percent(x) + '" width="' + percent(d.cashPct) + '" y="0" height="16"/>' + (d.cashPct >= 12 ? '<text x="' + percent(x) + '" dx="8" y="12">cash ' + pct(d.cashPct) + '</text>' : "");
    strip = '<svg class="strip" role="img" aria-label="Portfolio weights on a true 100 percent scale">' + strip + '</svg><p class="split"><span>Invested ' + pct(d.investedPct) + (remainder === null ? ' in ' + d.holdings.length + ' holdings' : '') + '</span><span>Cash, ready for a dip ' + pct(d.cashPct) + '</span></p>';
  } else strip = '<p class="key">' + ({ weight: "No portfolio bar today: a weight is missing.", negative: "No portfolio bar today: part of it is borrowed or held short.", sum: "No portfolio bar today: the weights do not add up to 100%." }[d.stripReason ?? "sum"]) + '</p>';
  if (remainder !== null && !d.stripReason) all.push({ symbol: "", name: "Everything else", weightPct: remainder, movePct: null, flag: null });
  if (d.stripReason) all.push({ symbol: "", name: !finite(d.cashPct) || Math.abs(d.cashPct).toFixed(1) === "0.0" ? "Cash" : d.cashPct! < 0 ? "Cash, borrowed" : "Cash, ready for a dip", weightPct: finite(d.cashPct) && Math.abs(d.cashPct).toFixed(1) === "0.0" ? 0 : d.cashPct, movePct: null, flag: null });
  const rows = all.map(r => '<li' + (r.flag ? ' class="flag"' : !r.symbol ? ' style="color:var(--dim)"' : "") + '><span class="co">' + safe(r.name, "Holding name", 12) + (r.flag ? '<em>' + safe(r.flag, "Holding reason", 6) + '</em>' : "") + '</span><span class="num"' + (!r.symbol ? ' style="color:var(--dim)"' : '') + '>' + pct(r.weightPct) + '</span>' + moveBar(r.movePct) + '<span class="num"' + (!r.symbol ? ' style="color:var(--dim)"' : '') + '>' + signed(r.movePct) + '</span></li>').join("");
  const day = d.moveDate ? new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(d.moveDate + "T12:00:00Z")) : "move";
  return '<section class="hold" aria-labelledby="h-hold"><h2 id="h-hold">What you hold</h2>' + (flags.length ? '<p class="answer">' + safe(answer, "Holdings answer", 40) + '</p>' : "") + strip + '<div class="heads hd"><span></span><span>weight</span><span>' + day + '</span><span></span></div><ol class="rows">' + rows + '</ol><p class="key">Moves are ' + (d.moveDate ? "the completed session of " + shortDate(d.moveDate) : "unavailable") + ', on one scale of 3% each way.</p></section>';
}
function eventsHTML(events: PageEvent[], h: DailyHand, today: string) {
  const dangling = (h.eventReasons ?? []).filter(reason => !events.some(e => e.id === reason.eventId));
  if (dangling.length) throw new HandError("eventReasons has dangling annotations: " + dangling.map(r => r.eventId).join(", ") + ". Rendered event ids: " + (events.map(e => e.id).join(", ") || "none") + ".");
  if (events.length < 2) return "";
  const e = events[0]!, first = (e.date === today ? "Today" : shortDate(e.date)) + (e.date === today && e.time ? " at " + e.time : "") + ": " + e.title + ".";
  return '<section class="next" aria-labelledby="h-next"><h2 id="h-next">What the desk watches next</h2><p class="answer">' + safe(first, "Next event", 30) + '</p><ol class="dates">' + events.map(e => '<li><span class="when"><b>' + new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(e.date + 'T12:00:00Z')) + '</b>' + (e.date === today && e.time ? '<i>' + safe(e.time, "Event time", 4) + ' ' + esc(deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")) + '</i>' : e.timingLabel ? '<i>' + safe(e.timingLabel, "Event timing", 12) + '</i>' : "") + '</span><span class="ev"><b>' + safe(e.title, "Event title", 12) + '</b>' + (!e.confirmed ? ' <em>expected</em>' : "") + (h.eventReasons?.find(r => r.eventId === e.id) ? '<br/>' + esc(h.eventReasons.find(r => r.eventId === e.id)!.why) : "") + '</span></li>').join("") + '</ol><p class="key">' + (events.some(e => e.date === today && e.time) && !events.some(e => e.timingLabel && /[0-9]/.test(e.timingLabel)) ? 'Times are ' + esc(deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")) + '. ' : '') + '“Expected” means the company has not confirmed the date yet.</p></section>';
}
export function emptyDailyPage(asOf = new Date().toISOString()): DailyPageData {
  return { asOf, accountAt: null, latestBar: null, pricesAt: null, actions: [], waiting: [], dip: null, plan: null, holdings: [], moveDate: null, cashPct: null,
    investedPct: null, remainderPct: null, stripReason: "weight", actionChecks: ["not_checked", "not_checked", "not_checked", "not_checked"],
    holdingChecks: ["not_checked", "not_checked", "not_checked", "not_checked"], events: [], notices: [] };
}
export function renderDailyPage(d: DailyPageData, input: DailyHand): string {
  const h = validateDailyHand(input), today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(d.asOf));
  const head = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: deskTimeZone() }).format(new Date(d.asOf));
  const content = !d.accountAt ? '<h1>No usable saved account reading or end-of-day statement.</h1><p class="note">Run the desk’s <code>account</code> tool, then make this page again.</p>' :
    '<header class="top"><p class="day">' + head + '</p>' + (d.pricesAt ? '<p class="stamp">prices of ' + stamp(d.pricesAt) + '</p>' : "") + '</header>' + actionsHTML(d, h, today) + '<div class="cols">' + waitingHTML(d.waiting) + dipHTML(d.dip) + planHTML(d.plan) + holdingsHTML(d) + eventsHTML(d.events, h, today) + '</div>';
  const footer = '<footer><p><i class="sw act"></i>Amber marks what needs you. <i class="sw wait"></i>Grey is waiting. Hollow is a proposal; filled is agreed and watched.</p><p>' + (d.accountAt && d.accountSource === "statement" ? "End-of-day statement of " + shortDate(d.accountAt) + "." : d.accountAt ? "Account read " + stamp(d.accountAt) + " " + deskTimeZone().split("/").at(-1)!.replaceAll("_", " ") + "." : "") + (d.latestBar ? " Latest bar " + shortDate(d.latestBar) + "." : "") + '</p>' + d.notices.map(n => '<p>' + safe(n, "Data notice", 40) + '</p>').join("") + '</footer>';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"/><title>Morning desk</title><style>' + CSS + '</style></head><body><main>' + content + footer + '</main></body></html>';
}
