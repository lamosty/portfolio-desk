import { sessionClock, US_SESSION_HOLIDAYS } from "../data/volume";

export const OWNER_REPLY_MARKER = "[OML desk owner reply]";
const LOG_IDEA = "mcp__desk__log_idea", LOG_POST = "mcp__desk__log_post";
const LIVE_TOOLS = new Set(["mcp__desk__account", "mcp__desk__quotes"]);
const DESK_TOOLS = new Set([...LIVE_TOOLS, LOG_IDEA, LOG_POST]);
// File reads and searches: the tax gate counts one under the Book as a read of a company's results record.
const FILE_TOOLS = new Set(["Read", "Bash", "Grep"]);
const RESEARCH_TOOLS = new Set(["symbol", "chart", "event_study", "bet_card", "options_calc", "option_chain"].map(name => `mcp__desk__${name}`));
// Tools whose reply can carry the desk's record of a company's results: its page, notes or results data, and
// file reads under the Book.
const RECORD_TOOLS = new Set(["symbol", "read_notes", "earnings"].map(name => `mcp__desk__${name}`));
const FRESH_MS = 15 * 60_000;

type Dict = Record<string, unknown>;
const record = (value: unknown): value is Dict => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string => typeof value === "string" ? value : "";
const object = (value: unknown): Dict => record(value) ? value : {};
const blocks = (value: unknown): Dict[] => Array.isArray(value) ? value.filter(record) : [];
const text = (value: unknown): string => typeof value === "string" ? value :
  blocks(value).filter(block => block.type === "text").map(block => str(block.text)).join("\n");

// taxCompany: set when the tool's reply pairs earnings per share with profit before tax; it holds the company's ticker and
// Book title words, so a sentence about that company's own results is told apart from another company's.
type Call = { name: string; input: Dict; at: number; checkState?: string; holdings?: string[]; taxCompany?: string[] };
type Prompt = { id: string; at: string; owner: boolean; routed?: boolean; text: string; image: boolean };
type Turn = { prompt: Prompt; calls: Call[]; researched: Set<string>; reply: string; replyAt: number };
// The gates check facts: a recorded paste, fresh live prices, a check pair or an unchecked label, the logged sell price
// against the Book label, the tax figures and the shape of the owner's pot pick. They never police judgement or wording:
// how hard to push back, which Book page to read, how to admit a mistake or whether an unchecked buy names a valuation
// is left to the answer itself.
export type GateMiss = { gate: "paste" | "live-check" | "call" | "price-line" | "tax" | "pick"; reason: string };
export type GateMode = "reply" | "background";
/** The company's name from its Book page title ("Ficx Corp" for FICX): replies name holdings by company. */
export type HoldingNameLookup = (symbol: string) => string | undefined;
/** companyName: the registered name ("Fictex Incorporated"), for companies without a Book page. */
/** The Book's labels: "trade" marks the play-money pot; a name labelled otherwise is not a pot pick. */
export type BookLabelLookup = () => { symbol: string; label: string }[];
/** Thrown by a label lookup when the Book's labels could not be read completely, with the labels that were read:
 *  the pick gate must not take a lost label for an unlabelled name. */
export class BookLabelsUnreadable extends Error {
  constructor(readonly labels: { symbol: string; label: string }[]) { super("The Book's labels could not be read completely."); }
}
type GateContext = { holdingName?: HoldingNameLookup; companyName?: HoldingNameLookup; labels?: BookLabelLookup };

const SOURCE = /^Source conversation: https?:\/\/[^/\s]+\/hosts\/[\w-]+\/(?:claude|codex|opencode|shell)\/[\w%-]+[ \t]*(?:\r?\n|$)/;
const BOARD_REPLY = /^This came from the owner's (?:Telegram|authenticated desk page)\./;
const SCHEDULED = /^(?:Results watch\. Information only; no order is authorized\.|Task:[^\n]*\n(?:\s*\n)?\s*late:|\d{1,2}:\d{2}\b[^\n]{0,85}\b(?:Topic\b|results: read\b))/i;

function promptInput(content: unknown, mode?: GateMode) {
  const body = text(content).trimStart().replace(/^<pasted_content\b[^>\n]*>\s*/, "");
  const source = SOURCE.exec(body);
  const message = body.slice(source?.[0].length ?? 0).trimStart();
  const image = blocks(content).some(block => block.type === "image");
  if (mode === "background") return { owner: false, text: "", image: false };
  if (mode === "reply" || message.startsWith(OWNER_REPLY_MARKER + " ") || message.startsWith(OWNER_REPLY_MARKER + "\n") || BOARD_REPLY.test(message)) {
    // The transport surrounds the owner's current messages with the brief, past
    // messages and retained evidence. Those do not belong to this turn.
    const start = message.search(/^[ \t]*\{[ \t]*(?:\r?\n[ \t]*)?"(?:kind|thread|newMessages)"\s*:/m);
    const payload = start < 0 ? "" : message.slice(start);
    const end = /^}[ \t]*(?=\r?$)/m.exec(payload);
    const parsed = JSON.parse(end ? payload.slice(0, end.index + 1) : payload.split(/\r?\n/, 1)[0]!);
    if (!["owner_reply", undefined].includes(parsed.kind) || !Array.isArray(parsed.newMessages)) throw new Error("Invalid owner reply envelope");
    const incoming = parsed.newMessages.filter((entry: unknown) => object(entry).direction === "in");
    return { owner: incoming.length > 0, routed: true, text: incoming.map((entry: Dict) => [str(entry.text), str(entry.transcript)].join("\n")).join("\n\n"),
      image: image || incoming.some((entry: Dict) => blocks(entry.media).some(media => media.kind === "image")) };
  }
  if (source || SCHEDULED.test(message)) return { owner: false, text: "", image: false };
  return { owner: true, text: message, image };
}

function* transcriptTurns(raw: string, mode?: GateMode): Generator<Turn> {
  let turn: Turn | undefined, assistantId: unknown;
  const pending = new Map<string, Call>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line);
    if (!record(row) || typeof row.type !== "string") throw new Error("Invalid transcript entry");
    if (row.isSidechain) continue;
    const message = object(row.message);
    const content = blocks(message.content);
    if (row.type === "user") {
      const receipts = content.filter(block => block.type === "tool_result");
      for (const receipt of receipts) {
        const id = str(receipt.tool_use_id);
        const call = pending.get(id);
        pending.delete(id);
        const result = text(receipt.content).trimStart();
        if (!call || receipt.is_error === true || /^Error:/i.test(result)) continue;
        if (call.name === LOG_IDEA || call.name === "mcp__desk__account") {
          let payload: Dict = {};
          try { payload = object(JSON.parse(result)); } catch { /* Older transcripts can have abbreviated results. */ }
          call.checkState = str(object(payload.check).state);
          if (call.name === "mcp__desk__account") call.holdings = blocks(payload.holdings).map(row => str(object(row.option).underlying) || str(row.symbol)).filter(Boolean);
        }
        if ((RECORD_TOOLS.has(call.name) || readsDeskData(call)) && pairsTaxFigures(result)) call.taxCompany = recordNames(call, result);
        turn?.calls.push(call);
      }
      if (row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly || row.promptSource === "system" || row.sourceToolAssistantUUID || receipts.length) continue;
      if (record(row.origin) && row.origin.kind !== "human") continue;
      const body = text(message.content).trimStart();
      if (/^<(?:system-reminder|local-command-[\w-]+|command-name|task-notification|stop-hook-feedback|hook-feedback)(?:\s|>)/.test(body)) continue;
      if (!body && !content.some(block => block.type === "image")) continue;
      const id = str(row.uuid), at = str(row.timestamp);
      if (!id || !Number.isFinite(Date.parse(at))) throw new Error("Invalid prompt identity");
      if (turn) yield turn;
      pending.clear();
      assistantId = undefined;
      turn = { prompt: { id, at, ...promptInput(message.content, mode) }, calls: [], researched: new Set(), reply: "", replyAt: NaN };
    } else if (row.type === "assistant" && turn) {
      const at = Date.parse(str(row.timestamp));
      for (const block of content) {
        if (block.type === "tool_use") {
          turn.reply = "";
          turn.replyAt = NaN;
          const name = str(block.name), id = str(block.id);
          const input = object(block.input);
          if (id && (DESK_TOOLS.has(name) || FILE_TOOLS.has(name) || RECORD_TOOLS.has(name))) pending.set(id, { name, at, input });
          if (RESEARCH_TOOLS.has(name)) {
            const symbols = Array.isArray(input.symbols) ? input.symbols : [];
            for (const value of [input.symbol, ...symbols, ...blocks(input.events).map(event => event.symbol)]) {
              const symbol = str(value).trim().toUpperCase();
              if (symbol) turn.researched.add(symbol);
            }
          }
        } else if (block.type === "text") {
          const id = message.id ?? row.uuid;
          turn.reply = id === assistantId && turn.reply ? turn.reply + "\n" + str(block.text) : str(block.text);
          turn.replyAt = at;
          assistantId = id;
        }
      }
    }
  }
  if (turn) yield turn;
}

const handle = (value: unknown) => /^@?([a-z0-9_]{1,30})$/i.exec(str(value).trim())?.[1]?.toLowerCase();
const X_LINK = /(?<![\w./@-])(?:https?:\/\/)?(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com(?![\w-]|\.[a-z0-9])(?:\/([a-z0-9_]{1,30})\/status\/\d+(?=[/?#\s).,>\]]|$))?/gi;
const AUTHOR_LINE = /^@([a-z0-9_]{1,30})(?=$|[ \t·])(.*)$/i;
const POST_TIME = /^(?:\d+[smhdw]\b|\d{1,2}:\d{2}\b)/i;
const AD_LINE = /^(?:Ad|Promoted)$/;
const MENTION = /(?<![\w@])@[a-z0-9_]{1,30}(?![\w@])/i;
const ENGAGEMENT_LINE = /^\d[\d,.]*[ \t]*[km]?[ \t]+(?:views|likes|reposts|bookmarks)$/im;
const POST_SHAPE = /(?:^\s*@\w+\s*\n\s*\S|^\s*>\s*\S|["“][^"”\n]{3,}["”]|\bposted\b|\b\d[\d,.]*\s*[km]?\s+(?:views|likes|reposts|bookmarks)\b|\b\d{1,2}:\d\d\s*[ap]m\b|\b\d{4}-\d{2}-\d{2}\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\b|(?:·|•)\s*\d+\s*[smhd]\b)/mi;
const UPLOAD = /(?:~|\/home\/[^/\s]+)\/\.local\/share\/[\w-]+\/uploads\//;
const UPLOAD_PATH = new RegExp(`${UPLOAD.source}\\S*`, "g");

function pastedPostParts(text: string) {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const headers: { line: number; author: string }[] = [];
  let bodyStart = -1;
  for (const [i, line] of lines.entries()) {
    const match = AUTHOR_LINE.exec(line);
    if (!match) continue;
    const suffix = match[2]!.trim();
    if (suffix && !suffix.startsWith("·") && !POST_TIME.test(suffix)) continue;
    const marker = suffix || lines[i + 1] || "";
    const hasMarker = marker.startsWith("·") || POST_TIME.test(marker) || AD_LINE.test(marker);
    // An X copy can put a leading body mention on its own line just after the timestamp.
    if (i === bodyStart && !hasMarker) continue;
    headers.push({ line: i, author: match[1]!.toLowerCase() });
    bodyStart = hasMarker ? i + (suffix ? 1 : 2) : -1;
    if (marker === "·" && POST_TIME.test(lines[bodyStart] ?? "")) bodyStart++;
  }
  const authors = new Set<string>();
  const retained = [lines.slice(0, headers[0]?.line ?? lines.length).join("\n")];
  for (const [i, header] of headers.entries()) {
    const block = lines.slice(header.line, headers[i + 1]?.line ?? lines.length);
    if (block.some(line => AD_LINE.test(line))) continue;
    authors.add(header.author);
    retained.push(block.join("\n"));
  }
  return { authors, content: retained.join("\n") };
}

function pasteMiss(turn: Turn) {
  const { text, image } = turn.prompt;
  const { authors, content } = pastedPostParts(text);
  const links = [...content.matchAll(X_LINK)];
  const pastedPost = (MENTION.test(content) && POST_SHAPE.test(content)) || ENGAGEMENT_LINE.test(content);
  if (!image && !UPLOAD.test(content) && !links.length && !authors.size && !pastedPost) return;
  for (const link of links) {
    const author = handle(link[1]);
    if (author && author !== "i") authors.add(author);
  }
  const records = turn.calls.filter(call => call.name === LOG_IDEA || call.name === LOG_POST);
  for (const call of records) {
    if (call.name === LOG_POST) {
      authors.delete(handle(call.input.handle) ?? "");
      if (Array.isArray(call.input.replies)) for (const reply of call.input.replies) authors.delete(handle(reply) ?? "");
    } else authors.delete(handle(str(call.input.origin).replace(/^(?:x|twitter):\s*/i, "")) ?? "");
  }
  const missing = [...authors].map(author => "@" + author).join(", ");
  if (missing || !records.length) return `Paste gate: record ${missing || "the post or image"} with log_idea (market call) or log_post (no call) before answering.`;
}

const MARKET = /(?:\b(?:S\s*&\s*P\s*500|Nasdaq|Dow|Russell 2000|SPY|QQQ|VIX|Bitcoin|BTC|Ethereum|Treasur(?:y|ies)|Wall Street|buy|sell|trim|hold|shares?|stocks?|portfolio|ticker|invest(?:ing|ment)?|earnings|dividends?|valuation|financial markets?|the markets?\b(?!\s+(?:partner|desk))|market (?:price|move|open|close|hours|rally|selloff)|\d[\d.,]*\s*(?:USD|EUR)\b)\b|\b(?:up|down|rose|fell|gained|lost)\s+[\d.,]+\s*%|[$€]\s*\d)/i;
const INDEX = /\b(?:S\s*&\s*P\s*500|Nasdaq(?:[ -]100)?|Dow)\b/gi;
const INDEX_MOVE = /(?:[+\-−]\s*|\b(?:up|down|off|rose|fell|gained|lost)\s+)\d[\d.,]*\s*%|\b\d(?:,?\d){2,}(?:\.\d+)?\b(?![\d,.]|\s*%)[^\n%]{0,20}\d[\d.,]*\s*%/i;
const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });
const ACTION = /\b(?:buy|add(?:\s+to)?|sell|trim)\b/gi;
const SYMBOL = /(?<![\w.])\$?([A-Z][A-Z0-9]{0,7}(?:[./-][A-Z0-9]{1,4})?)(?![\w/-]|\.[A-Za-z0-9])/g;
const NON_SYMBOLS = new Set(["A", "I", "US", "EU", "UK", "USD", "EUR", "GBP", "ETF", "ETFs", "CEO", "CFO", "SEC", "NYSE", "NAV", "EPS", "IPO", "GDP", "GAAP", "CET", "UTC", "EST", "EDT", "FED", "S&P"]);
const UNCHECKED = /\b(?:unchecked|not (?:yet )?checked|without (?:a |the )?check pair)\b/i;
const DIRECT_CALL = /(?:^\s*[-\u2022>\d.) ]*|[:|—–]\s*|\b(?:i['’]d|we['’]d|(?:i|we|you)\s+(?:would|should|need to)|(?:my|our)\s+(?:lean|call|recommendation)\s+is\s+to|then|please)\s+)$/i;
const LABELLED_CALL = /(?:[:|—–)]\s*(?:(?:i|we)\s+(?:would|should)\s+)?$|^\s*[-\u2022\d.) ]*\$?[A-Z][A-Z0-9./-]{0,11}\s+(?:(?:is|remains|stays)\s+(?:still\s+)?a\s+)?$)/i;
const CALL_SIZE = /^\s+(?:[a-z]+\s+){0,3}\d[\d.,]*(?:\s+(?:(?:more|additional)\s+)?shares?\b|\s*%\s+of\s+(?:(?:your|the|our|my)\s+)?portfolio\b)/i;
const CALL_NAME = /^\s+(?:(?:some|more of|shares? (?:of|in)|a stake in)\s+)?["“]?\p{Lu}[\p{L}'’.-]*\p{Ll}\b/u;
const ACTION_DETAIL = /^(?:\d|\p{Lu}[\p{L}\d])/u;

const plain = (reply: string) => reply.replace(/https?:\/\/\S+/g, "").replace(/[*_`]/g, "");

function hasIndexMove(text: string) {
  return text.split(INDEX).slice(1).some(part => INDEX_MOVE.test(part.slice(0, 60).split(/[;\n!?]|\.(?=\s|$)/, 1)[0]!));
}

// Angle 4 of AGENTS.md: when the tax rate moved earnings per share and profit before tax apart, one sentence gives
// both with their change. The wording alone does not hold: a reply can leave
// the tax move out, or say "profit before tax held flat" with no per-share figure beside it. So the reply is held when it names profit before
// tax (or a company's tax rate), or talks about reported results after a record read this turn pairs the two,
// until one sentence carries both terms and at least two figures. "Tax rate" alone is no trigger: the owner's own
// tax on gains uses those words. Coming results ("ahead of tonight's results"), an option "in profit" and another
// company's results ("Example Components' profit rose") are not a report of this company's earnings.
// A trigger sentence also carries a figure, so talk about the rule itself ("it gave profit before tax without
// earnings per share beside it") is not held without an actual numerical earnings claim.
const PER_SHARE = /\b(?:earnings|profit|income|loss)\s+per\s+share\b|\bper[- ]share\s+(?:earnings|profit|income)\b|\bEPS\b/i;
const BEFORE_TAX = /\b(?:profit|income|earnings)\s+before\s+(?:income\s+)?tax(?:es)?\b|\b(?:pre-?tax|before-tax)\s+(?:profit|income|earnings)\b/i;
const COMPANY_TAX = /\btax\s+rate\b[^]*\b(?:earnings|per\s+share|EPS|results|quarter)\b|\b(?:earnings|per\s+share|EPS|results|quarter)\b[^]*\btax\s+rate\b/i;
const REPORTED = /\b(?:reported|last|latest|this|that)\s+(?:(?:year|quarter)['’]s\s+)?(?:reported\s+)?(?:earnings|profits?|income|sales|revenue|results|quarter)\b|\b(?:earnings|profits?|income|sales|revenue)\s+(?:grew|rose|fell|dropped|jumped|slid|was|were|held|came)\b|\b(?:last night|yesterday)['’]s\s+results\b|\b(?:the|its|their)\s+results\s+(?:passed|showed|were|beat|missed|cleared)\b|\bper\s+share\b|\bEPS\b/i;
const POSSESSIVE = /(\p{Lu}[\p{L}\d.&-]*)['’]s\b/gu;
const FIGURE = /\d[\d.,]*\s*%|[$€]\s*\d|\b(?:flat|unchanged|steady|doubled|halved)\b/gi;
const figures = (sentence: string) => sentence.match(FIGURE)?.length ?? 0;
const joinsTaxFigures = (sentence: string) => PER_SHARE.test(sentence) && BEFORE_TAX.test(sentence) && figures(sentence) >= 2;
// A tool reply is often JSON, so its escaped line breaks and quotes are undone before it is split into sentences.
const unescaped = (result: string) => result.replace(/\\n/g, "\n").replace(/\\"/g, "\"");
const pairsTaxFigures = (result: string) => [...SENTENCES.segment(unescaped(result))]
  .some(({ segment }) => PER_SHARE.test(segment) && BEFORE_TAX.test(segment));
const readsDeskData = (call: Call) => ["Read", "Grep", "Bash"].includes(call.name)
  && /\.oml-desk\/book(?:\/|\b)/.test(str(call.input.file_path) + " " + str(call.input.path) + " " + str(call.input.command));
// The record's company: the ticker asked for or read from names/<TICKER>.md, and the words of its Book page title.
function recordNames(call: Call, result: string) {
  const path = /names\/([A-Z][A-Z0-9.-]{0,11})\.md\b/.exec(str(call.input.file_path) + " " + str(call.input.command))?.[1];
  const titles = [...unescaped(result).matchAll(/^\s*(?:\d+\s*[→\t|]\s*)?title:\s*(.+)$/gm)].flatMap(m => m[1]!.match(/\p{Lu}[\p{L}\d.&-]*/gu) ?? []);
  return [...new Set([str(call.input.symbol).trim().toUpperCase(), path ?? "", ...titles].filter(Boolean))];
}
// A sentence about the record's own results: reported-results words, and no other company's possessive in it.
const ownResults = (sentence: string, names: ReadonlySet<string>) =>
  REPORTED.test(sentence) && figures(sentence) > 0 && [...sentence.matchAll(POSSESSIVE)].every(match => names.has(match[1]!));

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const quoteOf = (sentence: string) => { const text = sentence.trim().replace(/\s+/g, " "); return text.length > 120 ? text.slice(0, 117) + "..." : text; };

// The play-money pot (AGENTS.md, "Checking a post"): it holds the owner's own picks, and the desk gives each only a
// size and a sell line, with no business test and no veto. A refusal, a wait for a price zone or a size cut below
// the room left would override a pick the owner is entitled to make. So when the owner says they want a name, the
// reply gives a weight, a share count and a sell line, sized down to the room left; a business view may sit beside
// the size as information. The owner's own no-trade words free the reply, and a full pot asks which pot holding to
// sell instead. A name the Book labels core, conviction or new money is an add, not a pick: price lines stay off
// real businesses.
const PLAY_POT_ASK = /\bmy\s+pick\b|\bsize\s+it\b|\bbuying\s+(?:it\s+)?anyway\b|\bplay[- ]?(?:money|pot)\b/i;
const PICK_VERB = String.raw`(?:buy(?!\s+back\b)|own|grab|add|pick\s+up|get\s+(?:some|a\s+few|in(?:to)?|\d+))\b`;
const WANTS = new RegExp([
  String.raw`\bi\s+(?:really\s+|still\s+|do\s+|just\s+)?(?:want(?:ed)?|wanna|would\s+like|['’]d\s+(?:really\s+)?like)\s+(?:to\s+)?${PICK_VERB}`,
  String.raw`\bi\s+(?:really\s+|still\s+|do\s+|just\s+)?(?:want(?:ed)?|wanna)\s+(?:some|a\s+few|a\s+bit\s+of|a\s+(?:small\s+)?(?:position|stake)\s+in|in\s+on)\b`,
  String.raw`\b(?:let\s+me|can\s+i|could\s+i|may\s+i|allow\s+me\s+to)\s+(?:just\s+)?${PICK_VERB}`,
  String.raw`\bi['’]?m\s+(?:going\s+to\s+|gonna\s+|about\s+to\s+)?buying\b|\bi['’]?m\s+(?:going\s+to|gonna|about\s+to)\s+buy(?!\s+back\b)\b`,
  String.raw`\bi\s+(?:will|['’]ll)\s+buy(?!\s+back\b)\b|\blet['’]?s\s+(?:buy(?!\s+back\b)|grab|add)\b`,
].join("|"), "gi");
// A fund in the same sentence is the core plan, not a pick.
const FUND = /\b(?:funds?|etfs?|index|s&p(?:\s*500)?|spy|voo|qqq)\b/i;
const NO_TRADE = /\b(?:don['’]?t|do\s+not)\s+(?:change|buy|trade|touch)\b|\bno\s+(?:trades?|changes?|orders?)\b|\bnot\s+(?:buying|trading)\b|\bjust\s+(?:asking|curious|wondering)\b|\bi\s+won['’]?t\s+buy\b/gi;
// "The desk said don't buy" repeats an earlier answer; it is not the owner's own no.
const QUOTING = /\b(?:told|tell(?:ing|s)?|said|say(?:ing|s)?|kept|keep)\s+(?:me\s+|us\s+)?:?\s*["“']?\s*$/i;
const PICK_WEIGHT = /(\d+(?:\.\d+)?)\s*%\s+of\s+(?:(?:your|the|our|my)\s+)?portfolio\b/i;
const PICK_COUNT = /\b\d[\d,]*\s+(?:(?:more|additional|\p{Lu}[\p{L}'’.-]*)\s+)?(?:[Ss]hares?|contracts?|units?)\b/u;
const SELL_LINE = /\bsell\b[^.?!\n]{0,60}?\b(?:below|under|beneath)\s+(?:about\s+)?[$€£]?\s?\d|\bsell\s+lines?\b[^.?!\n]{0,40}?[$€£]\s?\d|\b(?:stop|exit)(?:\s+line)?\s+(?:at|below|under)\s+[$€£]?\d|\bclos(?:e|es|ing)\s+(?:below|under)\s+[$€£]?\d/i;
const PICK_NO = /\b(?:don['’]t|do\s+not|wouldn['’]t|would\s+not|shouldn['’]t|should\s+not|won['’]t|not\s+going\s+to)\s+(?:\w+\s+)?(?:buy|add|own|touch|take)\b(?!\s+(?:more|over|above|beyond|past)\b)|\bno\s+(?:buy|new\s+(?:buy|position|shares))\b|\bnot\s+a\s+buy\b|\b(?:skip|pass\s+on)\s+(?:it|this|that|them|for\s+now)\b|\bi['’]d\s+(?:pass|skip)\b|\b(?:lean|answer|call|verdict)\s*(?:is|:|stays)\s*(?:a\s+)?(?:no|don['’]t|wait|skip|pass)\b/i;
const PICK_WAIT = /\bwait(?:ing)?\s+(?:for|until|till|on|to\s+see|a\s+(?:day|week|bit|few))\b|\bhold\s+off\b|\bnot\s+(?:yet|now|today)\b|\bnot\s+before\s+(?:the\s+|its\s+)?(?:results|report|earnings)\b|\b(?:better|best)\s+to\s+wait\b|\blet['’]?s\s+wait\b|\bi['’]d\s+wait\b|\b(?:buy|add|get\s+in)\b[^.?!\n]{0,30}\b(?:on|into)\s+(?:a\s+)?(?:dip|pullback|drop|sell-?off)\b|\b(?:buy|add)\b[^.?!\n]{0,40}\b(?:if|when|once|after)\s+it\s+(?:falls?|drops?|dips?|comes?\s+back|pulls?\s+back|gets?\s+back)\b|\b(?:entry|buy(?:ing)?)\s+zone\b|[$€£]\d[\d.,]*\s*[–—-]\s*[$€£]?\d[\d.,]*\s+zone\b/gi;
// "No need to wait for the report" and "drop the $10 wait on it" lift a wait rather than set one.
const NEGATED = /\b(?:no|not|never|without|drop|scrap|forget|ditch|lift|remove|abandon|stop)\b[^.?!,;]{0,15}$|n['’]t\s+(?:\w+\s+)?$/i;
// Up to three words may sit between the verb and its condition ("buy Fictex only once", "buy 40 Fictex shares when"),
// but not a second verb ("buy today and sell if the results disappoint"), "add more" or "even if".
const PICK_GAP = String.raw`(?!(?:\s+\d[\d,]*)?\s+(?:more|another|again)\b)(?:\s+(?!(?:and|but|then|or|sell|trim|exit|cut|stop)\b)[\w$'’.-]+){0,3}?\s+`;
const PICK_CONDITION = new RegExp(String.raw`\b(?:buy|add|enter|own)\b${PICK_GAP}only\s+(?:when|once|after|if)\b|\bonly\s+(?:buy|add|enter)\b[^.?!\n]{0,60}\b(?:when|once|after|if)\b|` +
  String.raw`\b(?:buy|add|enter)\b${PICK_GAP}(?<!\beven\s)(?:when|once|after|if)\b[^.?!\n]{0,60}\b(?:results?|report|quarter|earnings|shows?|proves?|turns?|cash|profits?|profitable|revenue|sales|guidance|margins?|contracts?|orders?|financing|funding|backlog)\b|\bbuy[- ]when\b`, "i");
const POT_FULL = /\b(?:pot|play[- ]money)\b([^.?!\n]{0,30}?)\b(?:full|at\s+(?:its\s+|the\s+)?(?:cap|limit)|maxed)\b/i;
const NO_ROOM = /\bno\s+(?:more\s+)?room\b[^.?!\n]{0,30}\b(?:pot|play)|\b(?:pot|play[- ]money)\b[^.?!\n]{0,30}\bno\s+(?:more\s+)?room\b/i;
const MAKES_ROOM = /\b(?:sell|trim|cut|close)\b[^.?!\n]{0,80}?\b(?:to\s+(?:make|free)\s+(?:up\s+)?(?:the\s+|some\s+)?(?:room|space)|to\s+fund\s+(?:it|this|the|your))\b|\bmake\s+room\b[^.?!\n]{0,40}?\b(?:sell|selling|trim|trimming)\b/i;
// Without an account read in the transcript, a sale names something capitalised: "sell your 60 Fictex shares".
const SALE_NAMED = /\b(?:[Ss]ell|[Tt]rim|[Cc]ut|[Cc]lose|[Ss]elling|[Tt]rimming)\s+(?:(?:the|your|all|half|of|\d[\d,]*)\s+)*\$?\p{Lu}/u;

/** Whether a text names a company: its ticker (any case from three letters, as the owner may type "ficx"), or the
 *  first word of its Book or registered name in any case ("fictex"). */
function mentions(symbol: string, text: string, context: GateContext) {
  const lookup = (names?: HoldingNameLookup) => { try { return names?.(symbol)?.trim(); } catch { return undefined; } };
  const word = (name: string, flags: string) => new RegExp(`(?<![\\p{L}\\d])\\$?${escapeRegExp(name)}(?![\\p{L}\\d])`, flags);
  if (word(symbol, symbol.length >= 3 ? "iu" : "u").test(text)) return true;
  return [lookup(context.holdingName), lookup(context.companyName)].some(name => {
    const first = name?.split(/[\s(,]/, 1)[0];
    return !!first && first.length >= 4 && word(first, "iu").test(text);
  });
}

// A lookup that throws could not read the Book; the readable part of its labels still counts.
const labelRead = (context: GateContext) => {
  try { return { labels: context.labels?.() ?? [], unreadable: false }; }
  catch (e) { return { labels: e instanceof BookLabelsUnreadable ? e.labels : [], unreadable: true }; }
};
const bookLabels = (context: GateContext) => labelRead(context).labels;
const tickersIn = (text: string) => [...text.matchAll(SYMBOL)].map(match => match[1]!).filter(symbol => !NON_SYMBOLS.has(symbol));

function knownSymbols(turn: Turn, earlier: Call[], context: GateContext) {
  return new Set([...tickersIn(plain(turn.prompt.text)), ...tickersIn(plain(turn.reply)), ...turn.researched,
    ...bookLabels(context).map(({ symbol }) => symbol), ...[...earlier, ...turn.calls].flatMap(call =>
      [str(call.input.symbol).trim().toUpperCase(), ...call.holdings ?? []])].filter(Boolean));
}

/** The owner says they want a name for the pot: a want, a "let me buy" or their pot words, not a fund, not a name the
 *  Book labels outside the pot, and not with their own no-trade words. */
function pickAsk(turn: Turn, earlier: Call[], context: GateContext) {
  const prompt = plain(turn.prompt.text).replace(UPLOAD_PATH, "");
  if ([...prompt.matchAll(NO_TRADE)].some(m => !QUOTING.test(prompt.slice(Math.max(0, m.index - 30), m.index)))) return;
  const labels = bookLabels(context);
  // A second question is not part of the pick: "my pick is FICX; should I buy NIMB too?".
  const clauses = prompt.split(/[;.!?\n]|\b(?:but|should\s+i)\b/i);
  const objects = clauses.filter(clause => PLAY_POT_ASK.test(clause));
  for (const m of prompt.matchAll(WANTS)) {
    const object = prompt.slice(m.index + m[0].length).split(/[;.!?\n]|\b(?:but|should\s+i)\b/i, 1)[0]!;
    if (FUND.test(object)) continue;
    const named = labels.filter(({ symbol }) => mentions(symbol, object, context));
    if (!named.length || named.some(({ label }) => label === "trade")) objects.push(object);
  }
  if (!objects.length) return;
  const symbols = new Set([...knownSymbols(turn, earlier, context)].filter(symbol => objects.some(object => mentions(symbol, object, context))));
  return { symbols };
}

function pickMiss(turn: Turn, earlier: Call[], context: GateContext) {
  const pick = pickAsk(turn, earlier, context);
  if (!pick) return;
  const reply = plain(turn.reply);
  // Quoted words are someone else's: a reply may quote an earlier refusal.
  const own = (s: string) => s.replace(/"[^"\n]*"|“[^”\n]*”/g, "\"\"");
  const sentences = [...SENTENCES.segment(reply)].map(({ segment }) => segment);
  const symbols = knownSymbols(turn, earlier, context);
  const aboutPick = (s: string) => !pick.symbols.size || [...pick.symbols].some(symbol => mentions(symbol, s, context)) ||
    ![...symbols].some(symbol => mentions(symbol, s, context));
  const waits = (s: string) => [...s.matchAll(PICK_WAIT)].some(m => !NEGATED.test(s.slice(Math.max(0, m.index - 25), m.index)));
  const clauses = sentences.flatMap(s => s.split(/;|\b(?:then|but|whereas)\b|\band\s+(?=(?:buy|add|do\s+not|don['’]t|wait)\b)/i));
  const refusals = clauses.filter(clause => {
    const s = own(clause);
    return aboutPick(s) && !s.trimEnd().endsWith("?") && (PICK_NO.test(s) || waits(s) || PICK_CONDITION.test(s));
  });
  const full = sentences.some(sentence => {
    const s = own(sentence), m = POT_FULL.exec(s);
    return m && !/\b(?:not|no)\b|n['’]t\b/i.test(m[1]!) || NO_ROOM.test(s);
  });
  const holdings = [...earlier, ...turn.calls].findLast(call => call.holdings?.length)?.holdings ?? [];
  // The sale must be a pot holding: one the Book labels core or conviction does not make room in the pot.
  const outside = new Set(bookLabels(context).filter(({ label }) => label !== "trade").map(({ symbol }) => symbol));
  const pot = holdings.filter(symbol => !outside.has(symbol));
  const makesRoom = clauses.some(s => MAKES_ROOM.test(s) && PICK_COUNT.test(s.split(/\b(?:buy|add)\b/i, 1)[0]!) &&
    (holdings.length ? pot.some(symbol => mentions(symbol, s, context)) : SALE_NAMED.test(s)));
  // The funding sale's count and the pot's size cannot stand in for the pick's own terms.
  const pickReply = clauses.filter(s => !MAKES_ROOM.test(s) && aboutPick(s)).join(" ");
  const lacks = [!PICK_WEIGHT.test(pickReply) && "its weight as a % of the owner's portfolio", !PICK_COUNT.test(pickReply) && "the share count",
    !SELL_LINE.test(pickReply) && "a sell line at a price"].filter(Boolean);
  const fixes = [refusals.length && `cut ${refusals.map(s => `"${quoteOf(s)}"`).join(", ")}: a no, a wait or a business test is not the answer`,
    lacks.length && `give ${lacks.join(", ")}`,
    full && !makesRoom && "the pot is full, so name the pot holding the owner sells to make room, with its share count"].filter(Boolean);
  // With the labels lost, a wanted core name looks like a pick: the gate still fires, but asks for the label
  // instead of telling the reply to drop the business test an add to a core holding needs.
  if (fixes.length && labelRead(context).unreadable) {
    const potTerms = [lacks.length && `give ${lacks.join(", ")}`,
      full && !makesRoom && "name the pot holding the owner sells to make room, with its share count"].filter(Boolean);
    return `Pick gate: the Book's labels could not be read, so this gate cannot tell a play-pot pick from an add to a core holding; check the name's label in the Book before answering. If it is a pot pick, ${potTerms.length ? potTerms.join(" and ") : "give its size and sell line"}; if the Book labels it outside the pot, answer it as an add with its business test.`;
  }
  if (fixes.length) return `Pick gate: the owner says they want this name, and their play-pot picks get a size and a sell line, never a no: a refused pick the owner was entitled to make costs them the trade. So ${fixes.join("; and ")}. If the pot has less room than the usual size, size it down to the room left. A business view may stay beside the size as information.`;
}

type ReplyCall = { symbol?: string; direction: "buy" | "sell"; weight?: number; weightPrecision: number; shareCount: boolean; unchecked: boolean };
const directionOf = (action: string) => /^(?:buy|add)(?:\b|$)/i.test(action) ? "buy" : /^(?:sell|trim)(?:\b|$)/i.test(action) ? "sell" : undefined;
const HEAR_WHEN = /\b(?:today|tonight|tomorrow|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm)\b|\b\d{4}-\d{2}-\d{2}\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b/i;
const namesReplyTime = (reply: string) => [...SENTENCES.segment(plain(reply))].some(({ segment }) =>
  /\b(?:hear|answer|reply|update|report back|get back|come back|back to you|tell you)\b/i.test(segment) && HEAR_WHEN.test(segment));

// Keep the direction and stated weight of each call: an old owner buy cannot clear a later desk sale or increase.
function replyCalls(reply: string, researched?: ReadonlySet<string>) {
  const calls: ReplyCall[] = [];
  let previous: ReplyCall[] = [];
  const lines = [...SENTENCES.segment(plain(reply))].flatMap(({ segment }) =>
    segment.split(/\r?\n|;\s+/).map(line => ({ line, sentence: segment })));
  for (const { line, sentence } of lines) {
    if (!line.trim()) continue;
    if (UNCHECKED.test(line) && /^\s*(?:this\b|the call\b|my call\b)/i.test(line)) {
      for (const call of previous) call.unchecked = true;
      continue;
    }
    const label = /^\s*\$?([A-Z][A-Z0-9./-]{0,11})(?=\s+(?:is|remains)\s+(?:still\s+)?(?:unchecked|not (?:yet )?checked)\b)/.exec(line);
    if (label) for (const call of calls) if (call.symbol === label[1]) call.unchecked = true;
    previous = [];
    if (line.trimEnd().endsWith("?")) continue;
    const actions = [...line.matchAll(ACTION)];
    for (const [index, action] of actions.entries()) {
      const before = line.slice(0, action.index);
      const after = line.slice(action.index + action[0].length, actions[index + 1]?.index);
      if (/^[-‑]\p{L}/u.test(after) || /\b(?:not|never|avoid|no|don't|don’t|won't|won’t|can't|can’t|wouldn't|wouldn’t)(?:\s+\w+){0,3}\s*$/i.test(before)) continue;
      const labelled = LABELLED_CALL.test(before);
      if (!labelled && !DIRECT_CALL.test(before) && !(previous.length && /\band\s*$/i.test(before))) continue;
      const linked = researched && researched.size > 0 && after.match(/[\p{L}\d]+/gu)?.slice(0, 4)
        .some(word => ACTION_DETAIL.test(word) || /^(?:shares|position)$/i.test(word));
      const direction = directionOf(action[0])!;
      const unchecked = UNCHECKED.test(after) || index === 0 && UNCHECKED.test(before);
      const weightText = PICK_WEIGHT.exec(after)?.[1] ?? (labelled ? PICK_WEIGHT.exec(before)?.[1] : undefined) ??
        (new Set(tickersIn(sentence)).size <= 1 ? PICK_WEIGHT.exec(sentence)?.[1] : undefined);
      const weight = weightText === undefined ? undefined : Number(weightText);
      const weightPrecision = weightText?.split(".")[1]?.length ?? 0;
      const shareCount = PICK_COUNT.test(after) || labelled && PICK_COUNT.test(before);
      const named: string[] = [];
      const tickers = [...after.matchAll(SYMBOL)].filter(match => !NON_SYMBOLS.has(match[1]!));
      const first = tickers[0];
      if (first) {
        named.push(first[1]!);
        let last = first;
        for (const next of tickers.slice(1)) {
          if (!/^\s*(?:,\s*(?:and|or)?|and|or|&|\/)\s*$/i.test(after.slice(last.index + last[0].length, next.index))) break;
          named.push(next[1]!);
          last = next;
        }
      } else {
        const subject = labelled ? [...before.matchAll(SYMBOL)].findLast(match => !NON_SYMBOLS.has(match[1]!))?.[1] : undefined;
        if (subject) named.push(subject);
        else if (linked) named.push(...researched);
      }
      const found: ReplyCall[] = [...new Set(named)].map(symbol => ({ symbol, direction, weight, weightPrecision, shareCount, unchecked }));
      if (!found.length && (CALL_SIZE.test(after) || CALL_NAME.test(after))) found.push({ direction, weight, weightPrecision, shareCount, unchecked });
      previous.push(...found);
    }
    calls.push(...previous);
  }
  return { calls, symbols: new Set(calls.flatMap(call => call.symbol ? [call.symbol] : [])) };
}

// A check pair only for the desk's own buy, add, sell or trim and for the owner's move above about 2% of the
// portfolio outside the play pot; the owner's pot picks need none. An unchecked label needs a reply time.
// GateContext has no standing-buy lookup, so an unchecked buy or add still needs its pair or the owner's matching pick.
// The 2% line is the desk's working number, not the owner's rule.
const OWNER_UNCHECKED_PCT = 2;

const gates: { gate: GateMiss["gate"]; check: (turn: Turn, earlier: Call[], now: number, context: GateContext) => string | undefined }[] = [
  { gate: "paste", check: pasteMiss },
  { gate: "live-check", check(turn, earlier, now) {
    const reply = plain(turn.reply);
    const discussion = reply.replace(/\b(?:buy(?:\s*(?:\/|or)\s*sell)?|sell|add|trim|hold)\s+(?:calls?|labels?|gates?|rules?|checks?)\b/gi, "");
    const prompt = plain(turn.prompt.text).replace(UPLOAD_PATH, "");
    const holdings = earlier.findLast(call => call.holdings?.length)?.holdings ?? [];
    const conversation = `${prompt}\n${discussion}`;
    const mentionedHolding = [...conversation.matchAll(SYMBOL)].some(match => holdings.includes(match[1]!));
    if (!MARKET.test(conversation) && !/\$[A-Z]{1,8}\b/.test(conversation) && !mentionedHolding && !replyCalls(reply).symbols.size) return;
    const { date, minute } = sessionClock(new Date(now).toISOString());
    const weekday = new Date(date + "T12:00:00Z").getUTCDay();
    if (minute < 480 || minute >= 1020 || !weekday || weekday === 6 || US_SESSION_HOLIDAYS.has(date)) return;
    const missing = [];
    if (!turn.calls.some(call => LIVE_TOOLS.has(call.name)) &&
        !earlier.some(call => LIVE_TOOLS.has(call.name) && call.at <= now && now - call.at <= FRESH_MS)) {
      missing.push("run account and quotes before a market reply");
    }
    const opening = reply.trim().split(/\r?\n[ \t]*\r?\n/, 1)[0]!;
    if (!hasIndexMove(opening)) {
      missing.push("open with today's index moves and the owner's holdings, in numbers");
    }
    if (missing.length) return `Live-check gate: ${missing.join(". ")}.`;
  } },
  { gate: "call", check(turn, earlier, _now, context) {
    const { calls } = replyCalls(turn.reply, turn.researched);
    const replyTime = namesReplyTime(turn.reply);
    let pending = calls.filter(call => !(call.unchecked && call.direction === "sell" && replyTime));
    const needsWeight = new Set<ReplyCall>();
    let covered = false;
    const pick = pickAsk(turn, earlier, context);
    const pot = new Set(bookLabels(context).filter(({ label }) => label === "trade").map(({ symbol }) => symbol));
    for (const { name, input, checkState } of [...earlier, ...turn.calls]) {
      if (name !== LOG_IDEA) continue;
      const symbol = str(input.symbol).trim().toUpperCase();
      const paired = !!str(input.check).trim() && !!str(input.review).trim() && input.check !== input.review &&
        checkState !== "not_checked" && (input.verdict === "agree" || input.verdict === "disagree");
      const size = typeof input.sizePctNav === "number" ? input.sizePctNav : undefined;
      const ownerMove = str(input.origin).trim().toLowerCase() === "owner" &&
        (pick?.symbols.has(symbol) || pot.has(symbol) || size !== undefined && size <= OWNER_UNCHECKED_PCT);
      if (paired) covered = true;
      pending = pending.filter(call => {
        if (call.symbol !== symbol) return true;
        if (paired) return false;
        if (!ownerMove || call.direction !== directionOf(str(input.action))) return true;
        if (call.weight === undefined) {
          if (call.shareCount) needsWeight.add(call);
          return call.shareCount;
        }
        // A rounded reply may repeat the logged size (1.96% as 2%), but cannot increase it.
        return size === undefined || !Number.isFinite(size) || call.weight > Number(size.toFixed(Math.min(call.weightPrecision, 100)));
      });
    }
    const symbols = new Set(pending.flatMap(call => call.symbol ? [call.symbol] : []));
    const fix = "needs log_idea with its check pair, or say it is unchecked, give the standing answer (a plain no to a new buy), and say when the owner will hear; if it is a standing buy the desk already checked, log_idea it again with that check and review.";
    const missing = [];
    if (symbols.size) {
      const weight = new Set(pending.filter(call => needsWeight.has(call)).map(call => call.symbol!));
      const picks = [...symbols].filter(symbol => !weight.has(symbol) && pick?.symbols.has(symbol));
      const desk = [...symbols].filter(symbol => !weight.has(symbol) && !pick?.symbols.has(symbol));
      if (weight.size) missing.push(`${[...weight].join(", ")}: give its weight as a share of the owner's portfolio.`);
      // With the labels lost, a wanted core name looks like a pick; the reply must not log a core add without its check.
      if (picks.length && labelRead(context).unreadable) missing.push(`${picks.join(", ")}: the Book's labels could not be read, so check the label first: a play-pot pick is logged with origin owner, their words, the size and the sell line, and a name the Book labels outside the pot needs log_idea with its check pair instead.`);
      else if (picks.length) missing.push(`${picks.join(", ")} is the owner's own play-pot pick: log_idea it with origin owner, their words, the size and the sell line; it needs no check pair.`);
      if (desk.length) missing.push(`${desk.join(", ")} ${fix}`);
    } else if (pending.some(call => !call.symbol) && !covered) missing.push(`this buy or sell call ${fix}`);
    if (missing.length) return `Call gate: ${missing.join(" ")}`;
  } },
  // AGENTS.md, Judgment: "Price lines belong only on play-pot names, agreed when the position opens; core holdings
  // carry a business test instead." A logged exit price on a core or new-money holding is a price line on a real
  // business, even beside advice not to sell. A price the owner wrote themselves this turn is their own line and passes.
  { gate: "price-line", check(turn, _earlier, _now, context) {
    const labels = new Map(bookLabels(context).map(({ symbol, label }) => [symbol.trim().toUpperCase(), label]));
    // "1,234.50" groups thousands; "12,34" is a decimal comma.
    const prices = [...turn.prompt.text.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?|[.,]\d+/g)]
      .map(([n]) => Number(/,\d{3}(?:\.|$)/.test(n) ? n.replaceAll(",", "") : n.replace(",", "."))).filter(Number.isFinite);
    const missing = new Map<string, string>();
    for (const { name, input } of turn.calls) {
      const exitPrice = input.exitPrice;
      if (name !== LOG_IDEA || typeof exitPrice !== "number" || !Number.isFinite(exitPrice) || input.legs || input.expiry ||
          /put|call|spread|straddle|strangle|collar|condor/i.test(str(input.action))) continue;
      const symbol = str(input.symbol).trim().toUpperCase(), label = labels.get(symbol);
      if (label === undefined || label === "trade" || prices.some(price => Math.abs(price - exitPrice) <= 0.005 + 1e-9)) continue;
      missing.set(symbol, label);
    }
    if (missing.size) return `Price-line gate: ${[...missing].map(([symbol, label]) =>
      `${symbol} is labelled ${label} in the Book, not trade, so it carries a business test, not a sell price.`).join(" ")} Drop exitPrice and say in the reply and the log what the business or its results must show; if the owner set the price themselves, quote their words.`;
  } },
  { gate: "tax", check(turn) {
    const sentences = [...SENTENCES.segment(plain(turn.reply))].map(({ segment }) => segment);
    const named = sentences.some(sentence => (BEFORE_TAX.test(sentence) || COMPANY_TAX.test(sentence)) && figures(sentence) > 0);
    const records = turn.calls.filter(call => call.taxCompany);
    const names = new Set(records.flatMap(call => call.taxCompany!));
    const recorded = records.length > 0 && sentences.some(sentence => ownResults(sentence, names));
    if ((named || recorded) && !sentences.some(joinsTaxFigures))
      return "Tax gate: when the tax rate moved earnings per share and profit before tax apart, give both with their change in one sentence, as in \"earnings per share fell 12% to $1.40, while profit before tax was flat\".";
  } },
  { gate: "pick", check: (turn, earlier, _now, context) => pickMiss(turn, earlier, context) },
];

function evaluate(turn: Turn, earlier: Call[], now: number, context: GateContext = {}): GateMiss[] {
  if (!turn.prompt.owner || !turn.reply.trim()) return [];
  return gates.flatMap(({ gate, check }) => {
    const reason = check(turn, earlier, now, context);
    return reason ? [{ gate, reason }] : [];
  });
}

export function inspectTranscript(raw: string, options: GateContext & { mode?: GateMode; now: number; reply?: string }) {
  const turns = [...transcriptTurns(raw, options.mode)];
  const latest = turns.pop();
  if (!latest) return;
  const turn = { ...latest, reply: options.reply ?? latest.reply };
  const { holdingName, companyName, labels } = options;
  return { prompt: turn.prompt.id, owner: turn.prompt.owner, routed: turn.prompt.routed,
    misses: evaluate(turn, turns.flatMap(previous => previous.calls), options.now, { holdingName, companyName, labels }) };
}

export function replayTranscript(raw: string, isAgentPrompt: (prompt: string) => boolean = () => false, context: GateContext = {}) {
  const results = [], earlier: Call[] = [];
  for (const turn of transcriptTurns(raw)) {
    if (turn.prompt.owner) {
      const now = Number.isFinite(turn.replyAt) ? turn.replyAt : Date.parse(turn.prompt.at);
      const misses = evaluate(turn, earlier, now, context);
      const agent = misses.length && !turn.prompt.routed && isAgentPrompt(turn.prompt.id);
      results.push({ at: turn.prompt.at, answered: !!turn.reply.trim(), misses: agent ? [] : misses.map(miss => miss.gate) });
    }
    earlier.push(...turn.calls);
  }
  return results;
}
