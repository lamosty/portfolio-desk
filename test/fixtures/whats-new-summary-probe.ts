import { mock } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "desk-summary-"));
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "legacy");
const now = Date.parse("2026-10-01T15:00:00Z"), NativeDate = Date;
let clock = now;
const mode = process.argv[2] ?? "normal";
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [clock]),
  get: (target, key) => key === "now" ? () => clock : Reflect.get(target, key) });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", marketdata: { dailyBudget: 0 } }));
const cfg = await import("../../src/config");
mock.module("../../src/config", () => ({ ...cfg, secret: () => undefined }));
let broker = 0, network = 0;
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { broker++; throw new Error("Synthetic broker unavailable"); } }));
globalThis.fetch = (async () => { network++; throw new Error("Synthetic provider forbidden"); }) as unknown as typeof fetch;
if (mode === "record-failure") {
  const scoreboard = await import("../../src/tools/scoreboard");
  mock.module("../../src/tools/scoreboard", () => ({ ...scoreboard, savedRecordByKind: () => { throw new Error("Synthetic saved record failure"); } }));
}
try {
  const { writeNote, readState } = await import("../../src/store");
  const { normalizeDecision, triggerKey } = await import("../../src/price-watch-model");
  const { whatsNew, compactWhatsNew, readNotesTool } = await import("../../src/tools");
  const { SUMMARY_ALLOWANCE_BYTES } = await import("../../src/tools/whats-new");
  const { emptyAgreementsStore, initAgreements } = await import("../../src/agreements");
  const { writeDeskViewLocked, updateDeskView } = await import("../../src/desk-view");
  const { writeWeeklyPageAtomic } = await import("../../src/weekly-page");
  initAgreements(dir, emptyAgreementsStore("2026-10-01T15:00:00Z"), {
    actor: "test", source: "probe", now: "2026-10-01T15:00:00Z",
  });
  const baseView = {
    version: 1 as const,
    updatedAt: "2026-10-01T15:00:00Z",
    view: { asOf: "2026-10-01", risk: "Synthetic risk.", fact: "Synthetic falsifier.", nextEuro: "Synthetic deployment." },
    holdings: [],
    signs: [] as any[],
    outside: [] as any[],
  };
  writeDeskViewLocked(dir, baseView);
  // Explicit pressure preserves the removal-order fixtures independently of the default allowance.
  const targetBytes = mode === "signs" || mode === "outside" ? 0 : mode === "floor" || mode === "book-lists" || /^(context|alarm|read|watch)/.test(mode)
    ? SUMMARY_ALLOWANCE_BYTES : undefined;
  // The context modes fill the 50,000-byte target to within a few bytes; line counts leave room for stateProjection and notes hint.
  const owner = "# Synthetic owner\n" + "Keep my exact words and unconfirmed preferences.\n".repeat(mode === "floor" ? 1300 : mode === "context-ceiling" ? 750 : mode.startsWith("context") ? 540 : 440)
    + (mode === "unicode" ? "€".repeat(6000) : "");
  writeFileSync(join(dir, "owner.md"), owner);
  if (mode === "book-lists" || mode.startsWith("context") || mode === "unicode") {
    const body = 'Synthetic weekly page: "whole", with \\ escapes and newlines.\n'.repeat(mode.startsWith("context") ? 174 : mode === "book-lists" ? 95 : 3);
    writeWeeklyPageAtomic(dir, "2026-10-01", `---\ntitle: This week\nupdated: 2026-10-01\nstatus: current\nsources: []\n---\n\n## Now\n\n${body}\n\n## Decided\n\n## Replaced\n`);
  }
  if (mode === "signs") {
    updateDeskView(dir, () => ({
      ...baseView,
      signs: [
        { id: "syn-supply", on: true, name: "Fictional supply squeeze", summary: "Fictional supply squeeze: output cut", since: "2026-09-20", updatedAt: "2026-09-20", symbols: ["SYN"],
          tripped: "A fictional supplier cut output", source: "https://example.com/fic", clears: "Output returns" },
        { id: "syn-old", on: false, name: "Fictional supply squeeze", summary: "Fictional supply squeeze: cleared", since: "2026-09-20", updatedAt: "2026-09-25", symbols: ["SYN"],
          tripped: "A fictional supplier cut output", source: "https://example.com/fic", clears: "Output returns" },
      ],
    }));
  }
  if (mode === "signs-corrupt") {
    writeFileSync(join(dir, "desk-view.json"), "{corrupt", "utf8");
  }
  if (mode === "outside") {
    // A dated row inside the 14 days, a linked company with a saved calendar, and one with none.
    mkdirSync(join(dir,"cache","earnings"),{recursive:true});
    writeFileSync(join(dir,"cache","earnings","SYNR.json"), JSON.stringify({ fetched: "2026-09-30T04:30:00.000Z", fetchedAt: "2026-09-30T04:30:00.000Z", rows: [{ reportDate: "2026-10-08", fiscal: "2026Q3" }] }));
    updateDeskView(dir, () => ({
      ...baseView,
      outside: [
        { kind: "date", id: "syn-supplier-day", date: "2026-10-05", status: "expected", title: "Fictional Supplier Inc: Investor day", who: "Fictional Supplier Inc", what: "Investor day",
          bears: ["SYN"], source: "https://example.com/fic", read: "2026-09-30" },
        { kind: "results", id: "syn-chain", title: "SYNQ, SYNR results", symbols: ["SYNQ", "SYNR"], bet: "Fictional chips", source: "https://example.com/fic", read: "2026-09-30" },
      ],
    }));
  }
  if (mode === "quiet") {
    // Two UTC day files around the fixed clock: one row older than 24 hours, one broken line, three counted rows.
    const row = (at: string, watch: string) => JSON.stringify({ at, watch, text: `Synthetic quiet line ${at} must stay in the log.` }) + "\n";
    mkdirSync(join(dir,"watch-quiet"));
    writeFileSync(join(dir,"watch-quiet","2026-09-30.jsonl"), row("2026-09-30T14:00:00.000Z","stress") + row("2026-09-30T16:00:00.000Z","stress") + "{broken\n");
    writeFileSync(join(dir,"watch-quiet","2026-10-01.jsonl"), row("2026-10-01T10:00:00.000Z","old-coin") + row("2026-10-01T14:59:00.000Z","old-coin"));
  }
  if(mode.startsWith("context")) writeFileSync(join(dir,"standing-plans.json"),readFileSync(join(import.meta.dir,"../../config/standing-plans.example.json")));
  const long = "Synthetic research sentence. ".repeat(400);
  // The research notes are two days old: notes of the last 24 hours are never cut, and these
  // fixtures test how older notes give way to their floor of three.
  clock = now - 48 * 3600_000;
  for (let i = 0; i < 20; i++) writeNote({title:`Synthetic note ${i}`,body:long+String(i),...(i===0?{headline:"Synthetic change worth opening."}:{}),source:"background",symbols:["SYN"],sources:[]});
  clock = now;
  writeNote({title:"Owner mode: active until 2026-10-02",body:mode === "mode-long" ? long : "I am trading this week.",source:"interactive",symbols:[],sources:[]});
  const history = join(dir, "market-history"); mkdirSync(history, { recursive:true });
  for (const symbol of ["syn", "bench"]) writeFileSync(join(history, symbol+".json"),JSON.stringify({series:{TRADES:[{date:"2026-09-29",close:100},{date:"2026-09-30",close:101}]}}));
  // The hundred ideas are thirty hours old: ideas of the last 24 hours are never cut, and these
  // fixtures test how older ideas give way to their floor of three.
  const ideas = Array.from({length:100}, (_,i) => normalizeDecision({id:`idea-${i}`,createdAt:new NativeDate(now-30*3600_000+i*1000).toISOString(),symbol:"SYN",action:"buy",source:"background",origin:"desk",direction:"long",horizonDays:30,thesis:long,sizePctNav:1,...(i===99?{entryMax:90}:{}),fillBy:"2026-10-10",exitPrice:80,invalidation:long},undefined));
  ideas.unshift(normalizeDecision({...ideas[0]!,id:"older-open",createdAt:"2026-09-01T12:00:00Z",horizonDays:90,fillBy:"2026-10-10"},undefined));
  // More critical watches than the normal preview: no close trigger may disappear for size.
  for(let i=0;i<5;i++) ideas.push(normalizeDecision({...ideas[0]!,id:`watch-${i}`,action:"market_watch",entryMax:undefined,marketWatch:{kind:"close_below",levels:[80+i],eventUntil:"2026-10-10",deliveryPolicy:"next_regular_close",currency:"USD",adjustment:"splits"}},undefined));
  if (mode.startsWith("watch-")) for(let i=0;i<120;i++) ideas.push(normalizeDecision({...ideas[0]!,id:`backlog-watch-${i}`,
    // watch-floor's backlog stays newer than the hundred ideas, and outside the ideas' 25-hour mark.
    createdAt:new NativeDate(now-(mode==="watch-floor"?26:48)*3600_000+i*1000).toISOString(),entryMax:90},undefined));
  if (mode.startsWith("record")) {
    const dates = Array.from({ length: 1003 }, (_, n) => new NativeDate(Date.UTC(2024, 0, 2 + n)).toISOString().slice(0, 10))
      .filter(date => ![0, 6].includes(new NativeDate(date).getUTCDay()));
    for (const symbol of ["ficx", "bench", "qqq"]) writeFileSync(join(history, `${symbol}.json`), JSON.stringify({ series: { TRADES:
      dates.map((date, n) => ({ date, close: 100 + n * (symbol === "bench" ? 1 : 2) })) } }));
    const call = (id: string, action: string, horizonDays: number, extra = {}) => normalizeDecision({ id, action, horizonDays,
      createdAt: "2024-01-02T15:00:00Z", symbol: "FICX", source: "interactive", origin: "desk", direction: "long", thesis: "Synthetic case.", ...extra }, undefined);
    ideas.splice(0, ideas.length, ...(mode === "record-empty" ? [] : [
      call("record-years", "buy", 400), call("record-none", "buy", 0), call("record-months", "buy", 90), call("record-weeks", "buy", 30),
      call("record-sale", "trim", 90), call("record-keep", "hold", 30, { createdAt: "2026-09-29T15:00:00Z" }),
      call("record-skip", "dont-buy", 30, { createdAt: "2026-01-05T15:00:00Z" }), call("record-deploy", "buy", 400, { symbol: "QQQ" }),
    ]));
    mkdirSync(join(dir, "grades"));
    const benchmark = JSON.parse(readFileSync(join(history, "bench.json"), "utf8")).series.TRADES;
    for (const idea of ideas) {
      const stock = JSON.parse(readFileSync(join(history, `${idea.symbol.toLowerCase()}.json`), "utf8")).series.TRADES;
      writeFileSync(join(dir, "grades", `${idea.id}.json`), JSON.stringify({ version: 2, stock, benchmark }));
    }
  }
  writeFileSync(join(dir,"ideas.jsonl"),ideas.map(i=>JSON.stringify(i)).join("\n")+"\n");
  const incidentCount = mode === "book-lists" ? 85 : mode.startsWith("alarm") ? ["alarm-ceiling","alarm-critical"].includes(mode) ? 300 : mode === "alarm-floor" ? 85 : 8 : 0;
  for (let i = 0; i < incidentCount; i++) {
    const critical = mode === "alarm-critical" && i === 0, decision = critical ? ideas.find(i=>i.id==="watch-0")! : ideas[0]!;
    const packet = { key: `synthetic-alarm-${i}`, rootId: ideas[0]!.id, headId: ideas[0]!.id, generation: "synthetic-generation", agreementIdentity: "synthetic-agreement", kind: "close", level: 100 + i,
      price: 93, observedAt: mode === "book-lists" ? new NativeDate(now-(incidentCount-i)*3600_000).toISOString() : "2026-09-01T20:00:00.000Z", expiresAt: "2026-09-02T20:00:00.000Z", decision: ideas[0], pollId: "synthetic-poll", publicationId: "synthetic-publication" };
    if (critical) Object.assign(packet,{key:triggerKey(decision,"close",80),rootId:decision.id,headId:decision.id,decision,level:80,observedAt:"2026-08-01T20:00:00.000Z"});
    const receipts = [
      { journalKind: "enqueue", id: `enqueued-${i}`, at: "2026-09-01T20:01:00Z", packet },
      { journalKind: "preparation", id: `batch-${i}`, at: "2026-09-01T20:01:00Z", deliveryVersion: 1, deadlineAt: "2026-09-01T20:06:00Z", keys: [packet.key] },
      { journalKind: "delivery_claim", id: `dispatch-${i}`, at: "2026-09-01T20:02:00Z", deliveryVersion: 1, batchId: `batch-${i}`, keys: [packet.key] },
      { journalKind: "terminal", id: `uncertain-${i}`, at: "2026-09-01T20:03:00Z", deliveryVersion: 1, batchId: `batch-${i}`, keys: [packet.key], outcome: "uncertain" },
    ];
    appendFileSync(join(dir, "ideas.jsonl"), receipts.map(r => JSON.stringify(r) + "\n").join(""));
  }
  if (incidentCount) for (let i = 0; i < 600; i++) appendFileSync(join(dir, "ideas.jsonl"), JSON.stringify({ journalKind: "poll_claim", id: `ordinary-poll-${i}`, at: "2026-10-01T12:00:00Z" }) + "\n");
  if (process.argv[2] === "alarm-integrity") appendFileSync(join(dir, "ideas.jsonl"), "invalid-record\n");
  if (process.argv[2] === "alarm-malformed") appendFileSync(join(dir, "ideas.jsonl"), JSON.stringify({ journalKind: "enqueue", id: "malformed-enqueue", at: "2026-10-01T12:00:00Z", packet: {} }) + "\n");
  const readCount = mode.startsWith("read") ? mode === "read-ceiling" ? 220 : ["read-floor","read-backlog"].includes(mode) ? 85 : 5 : 0;
  const readsFile = join(dir, "telegram/alarm-reads.json");
  if (readCount) {
    mkdirSync(join(dir, "telegram"));
    const turns: unknown[] = Array.from({ length: readCount }, (_, i) => ({ id: `read-${i}`, batchId: `batch-${i}`, messageId: 30 + i, acceptedAt: mode === "read-backlog" ? new NativeDate(now-(readCount-i)*3600_000).toISOString() : "2026-10-01T14:00:00Z", alarmText: "Synthetic accepted agreed alarm.",
      status: ["uncertain", "failed", "prepared", "claimed", "queued"][i % 5], completionLine: "No read: delivery is unconfirmed. Reply here to get one.", reason: "synthetic_test",
      packets: [{ decision: { symbol: "SYN", action: "buy" }, level: 100 + i, price: 93, observedAt: "2026-10-01T13:59:00Z" },
        ...(mode === "read-multi" ? [{ decision:{symbol:"SYNT",action:"trim"},level:73,price:72,observedAt:"2026-10-01T13:58:00Z" }] : []),
        ...(mode === "read-zone" ? [{ decision:{symbol:"SYNT",action:"buy",entryMin:91,entryMax:95},price:93,observedAt:"2026-10-01T13:58:00Z" }] : [])], updatedAt: "2026-10-01T14:00:00Z" }));
    if (process.argv[2] === "read-malformed") turns.push(null);
    writeFileSync(readsFile, JSON.stringify({ version: 1, admission: { version: 1, generation: "private-generation", chatId: "private-chat" }, turns }));
  }
  const readsBefore = readCount ? readFileSync(readsFile, "utf8") : "";
  const before = readFileSync(join(dir,"ideas.jsonl"),"utf8"), args = {peek:true,since:"2026-09-29T00:00:00Z"};
  // The first read creates the generated-page folder; compare stable subsequent evidence.
  await whatsNew({...args,detail:true});
  const detail = await whatsNew({...args,detail:true});
  if(mode.startsWith("context")) {
    detail.holdingEarningsNext10d = Array.from({length:mode==="context-earnings"?200:8},(_,i)=>({symbol:`SYN${i}`,date:i<4?"2026-10-02":"2026-10-06",dateStatus:i%2?"estimated":"confirmed",time:i%2?"before_open":"after_close",fiscal:"2026Q3",
      ...(i===0?{issuerTiming:{status:"ambiguous",printedTime:"22:00",printedZone:"CET",note:"Synthetic issuer timing."}}:{})}));
    detail.ownerTradingLast7d.bought = ["SYNA","SYNB","SYNC","SYND"];
    detail.ownerTradingLast7d.sold = ["SYNE","SYNF"];
  }
  // Keep the existing pressure on supporting lists after adding the protected record; zero still means no room.
  const summaryTarget = targetBytes ? targetBytes + Buffer.byteLength(JSON.stringify({ recordByKind: detail.recordByKind })) - 1 : targetBytes;
  const compact = compactWhatsNew(detail, summaryTarget);
  const state = readState(), regular = compactWhatsNew(await whatsNew({ ...args, peek: false, detail: true }), summaryTarget);
  if (mode === "growth") {
    const grown = compactWhatsNew({ ...detail, ownerContext: detail.ownerContext + "x".repeat(20_000) });
    const roomy = compactWhatsNew(detail, Infinity);
    const tight = compactWhatsNew(detail, 0);
    const listRows = (page: typeof compact) => ({ notes: page.notes, ideas: page.ideasLogged, open: page.openIdeas.ideas,
      watches: page.priceWatch.plans, alarms: page.alarmDelivery.unresolved, reads: page.alarmReads.unresolved,
      lists: page.projection.lists });
    console.log(JSON.stringify({ allowance: SUMMARY_ALLOWANCE_BYTES, protectedBytes: [detail.warningSigns, detail.stateProjection, detail.weekly, detail.ownerContext, detail.outsideDates, detail.recordByKind,
      ...compact.notes.filter(n => Date.parse(n.createdAt) >= now - 25 * 36e5), ...compact.ideasLogged.filter(i => Date.parse(i.createdAt) >= now - 25 * 36e5)]
      .reduce<number>((sum, part) => sum + (part === undefined ? 0 : Buffer.byteLength(JSON.stringify(part))), 0),
      before: compact.projection, after: grown.projection, sameLists: JSON.stringify(listRows(compact)) === JSON.stringify(listRows(grown)),
      roomy: roomy.projection, tight: tight.projection }));
  }
  if (mode.startsWith("record")) {
    const { savedRecordByKind } = await import("../../src/tools/scoreboard");
    const rows = mode === "record-failure" ? undefined : savedRecordByKind();
    const expected = rows ? [rows.buy_add.weeks, rows.buy_add.months, rows.buy_add.years, rows.buy_add.none, rows.sell_trim.months,
      rows.keep.weeks, rows.dont_buy.weeks, rows.deploy.years].map(row => ({ line: row.line, matured: row.matured, open: row.open })) : [];
    console.log(JSON.stringify({ compact, detail, regular, peek: await whatsNew(args), tight: compactWhatsNew(detail, 0), owner, network,
      expected, allLines: rows ? Object.values(rows).map(row => row.all.line) : [],
      withoutRecordTarget: compactWhatsNew({ ...detail, recordByKind: undefined } as unknown as typeof detail).projection.targetBytes }));
  }
  if (mode === "notes-day") {
    // Invented notes timed against the probe's clock, because compactWhatsNew reads the clock itself.
    // A higher number is always an older note, so newest first is ascending number.
    const fic = (n: number, minutesAgo: number, source: "interactive" | "background", bookImpact?: "needs-you" | "plan"): typeof detail.notes[number] => ({
      file: `fic-note-${String(n).padStart(3, "0")}.md`, title: `FICX note ${n}`, createdAt: new NativeDate(now - minutesAgo * 60_000).toISOString(),
      source, symbols: ["FICX"], body: "Invented FICX research line.", ...(bookImpact ? { bookImpact } : {}) });
    // Twenty background notes newer than ten interactive ones, all inside the last 24 hours.
    const thirty = [...Array.from({ length: 20 }, (_, i) => fic(i, 10 + i * 10, "background")),
      ...Array.from({ length: 10 }, (_, i) => fic(20 + i, 300 + i * 60, "interactive"))];
    // Two notes inside the last 24 hours, twenty older than 26 hours.
    const mixed = [fic(100, 30, "background"), fic(101, 60, "interactive"),
      ...Array.from({ length: 20 }, (_, i) => fic(102 + i, 26 * 60 + i * 60, "background"))];
    // Four notes between 24 and 25 hours old, inside the notes' hour of margin, and five older than 26 hours.
    const margin = [...Array.from({ length: 4 }, (_, i) => fic(150 + i, 24 * 60 + 10 + i * 15, "background")),
      ...Array.from({ length: 5 }, (_, i) => fic(154 + i, 26 * 60 + 10 + i * 60, "background"))];
    // 130 inside the last 24 hours, interleaved: of every 13, two interactive, one tagged background, ten plain background.
    const busy = Array.from({ length: 130 }, (_, i) => fic(200 + i, 5 + i * 10, i % 13 < 2 ? "interactive" : "background",
      i % 13 === 2 ? i % 26 === 2 ? "needs-you" : "plan" : undefined));
    const page = (notes: typeof detail.notes, target?: number) => compactWhatsNew({ ...detail, notes }, target);
    const pick = (p: ReturnType<typeof page>) => ({ files: p.notes.map(n => n.file), counts: p.projection.notes,
      targetBytes: p.projection.targetBytes, overTarget: p.projection.overTarget, detail: p.projection.detail,
      rowBytes: p.notes.filter(n => Date.parse(n.createdAt) >= now - 25 * 36e5).reduce((sum, n) => sum + Buffer.byteLength(JSON.stringify(n)), 0),
      others: JSON.stringify({ ideas: p.ideasLogged, open: p.openIdeas.ideas, watches: p.priceWatch.plans, alarms: p.alarmDelivery.unresolved,
        reads: p.alarmReads.unresolved, lists: p.projection.lists, cut: p.projection.cut }) });
    console.log(JSON.stringify({ none: pick(page([])), thirty: pick(page(thirty)), thirtyTight: pick(page(thirty, 1000)),
      mixed: pick(page(mixed)), mixedTight: pick(page(mixed, 0)), marginTight: pick(page(margin, 0)), busy: pick(page(busy)),
      sets: { thirty: thirty.map(n => n.file), mixed: mixed.map(n => n.file), margin: margin.map(n => n.file),
        busy: busy.map(n => ({ file: n.file, source: n.source, bookImpact: n.bookImpact ?? null })) } }));
  }
  if (mode === "ideas-day") {
    // Invented idea rows timed against the probe's clock; a higher number is always an older idea.
    const fic = (n: number, minutesAgo: number, source: "interactive" | "background"): typeof detail.ideasLogged[number] =>
      ({ ...detail.ideasLogged[0]!, id: `fic-idea-${String(n).padStart(3, "0")}`, symbol: "FICX", source, createdAt: new NativeDate(now - minutesAgo * 60_000).toISOString() });
    // Twelve background ideas inside the last 24 hours.
    const twelve = Array.from({ length: 12 }, (_, i) => fic(i, 10 + i * 60, "background"));
    // Four ideas between 24 and 25 hours old, inside the hour of margin, and five older than 26 hours.
    const margin = [...Array.from({ length: 4 }, (_, i) => fic(50 + i, 24 * 60 + 10 + i * 15, "background")),
      ...Array.from({ length: 5 }, (_, i) => fic(54 + i, 26 * 60 + 10 + i * 60, "background"))];
    // 130 inside the last 24 hours: of every 13, two interactive and eleven background.
    const busy = Array.from({ length: 130 }, (_, i) => fic(100 + i, 5 + i * 10, i % 13 < 2 ? "interactive" : "background"));
    const page = (ideasLogged: typeof detail.ideasLogged, target?: number) => compactWhatsNew({ ...detail, ideasLogged }, target);
    const pick = (p: ReturnType<typeof page>) => ({ ids: p.ideasLogged.map(i => i.id), counts: p.projection.ideasLogged, overTarget: p.projection.overTarget });
    console.log(JSON.stringify({ twelveTight: pick(page(twelve, 0)), marginTight: pick(page(margin, 0)), busy: pick(page(busy)),
      sets: { twelve: twelve.map(i => i.id), margin: margin.map(i => i.id), busy: busy.map(i => ({ id: i.id, source: i.source })) } }));
  }
  if (mode === "since-cap") {
    // A saved mark forty days old, as a reader that always passes peek leaves it, one note ten days old and one a day old.
    const { writeState } = await import("../../src/store");
    const mark = new NativeDate(now - 40 * 864e5).toISOString();
    writeState({ ...readState(), lastSessionAt: mark });
    clock = now - 10 * 864e5;
    writeNote({ title: "FICX ten days", body: "Invented FICX line.", source: "background", symbols: ["FICX"], sources: [] });
    clock = now - 23 * 36e5;
    writeNote({ title: "FICX one day", body: "Invented FICX line.", source: "background", symbols: ["FICX"], sources: [] });
    clock = now;
    const plain = await whatsNew({ peek: true, detail: true }), explicit = await whatsNew({ peek: true, detail: true, since: mark });
    console.log(JSON.stringify({ mark, stateAfter: readState().lastSessionAt, plainSince: plain.since, plainTitles: plain.notes.map(n => n.title),
      explicitSince: explicit.since, explicitTitles: explicit.notes.map(n => n.title) }));
  }
  const note = compact.notes[0] ?? detail.notes[0]!, complete = readNotesTool({query:note.file}).notes[0]!;
  if(mode === "book-lists" || mode.startsWith("context")) console.log(JSON.stringify({
    sizes:{compact:Buffer.byteLength(JSON.stringify(compact)),detail:Buffer.byteLength(JSON.stringify(detail)),regular:Buffer.byteLength(JSON.stringify(regular))},
    sections:Object.fromEntries(Object.entries(compact).map(([key,value])=>[key,JSON.stringify(value).length])),
    wholeOwner:compact.ownerContext===owner&&regular.ownerContext===owner,
    wholeBook:JSON.stringify(compact.weekly)===JSON.stringify(detail.weekly)&&JSON.stringify(regular.weekly)===JSON.stringify(detail.weekly),
    firstPageCharacters:JSON.stringify(detail.weekly).length+JSON.stringify(detail.stateProjection).length, ownerCharacters:JSON.stringify(owner).length, projection:compact.projection,
    earningsDetail:detail.holdingEarningsNext10d,
    newestNoteFiles:[...detail.notes].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,3).map(n=>n.file),
    lists:{notes:compact.notes.map(n=>n.file),ideasLogged:compact.ideasLogged.map(i=>i.id),openIdeas:compact.openIdeas.ideas.map(i=>i.id),alarms:compact.alarmDelivery.unresolved.map(r=>r.when),earnings:compact.holdingEarningsNext10d,bought:compact.ownerTradingLast7d.bought,sold:compact.ownerTradingLast7d.sold,plans:compact.standingPlans,criticalWatches:compact.priceWatch.plans.filter(p=>p.critical).length},
    totals:{notes:detail.notes.length,ideasLogged:detail.ideasLogged.length,openIdeas:detail.openIdeas.ideas.length,alarms:detail.alarmDelivery.unresolved.length},
    sourceUnchanged:before===readFileSync(join(dir,"ideas.jsonl"),"utf8"),state,nonPeekState:readState(),network,
  }));
  else if (!["growth", "notes-day", "ideas-day", "since-cap"].includes(mode) && !mode.startsWith("record")) console.log(JSON.stringify({compact,detail,regular,owner,...(mode==="quiet"?{tight:compactWhatsNew(detail,0)}:{}),incidentCount,readCount,readsUnchanged:readCount?readsBefore===readFileSync(readsFile,"utf8"):true,sourceUnchanged:before===readFileSync(join(dir,"ideas.jsonl"),"utf8"),state,nonPeekState:readState(),completeNote:complete.body,broker,network}));
} finally { rmSync(dir,{recursive:true,force:true}); }
