import { expect, test } from "bun:test";
import { join } from "node:path";

async function probe(mode = "normal") {
  const child = Bun.spawn([process.execPath, "test/fixtures/whats-new-summary-probe.ts", mode], {
    cwd: join(import.meta.dir, ".."), env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH! }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  return JSON.parse(out);
}

test("costly-key saved watch line survives compact and detailed handoff", async () => {
  const { compact, detail, network } = await probe();
  expect(compact.costlyKeyWatch).toContain("not started");
  expect(compact.costlyKeyWatch).toBe(detail.costlyKeyWatch);
  expect(network).toBe(0);
});

test("quiet watch counts appear in the peek, compact and regular forms, empty without a log", async () => {
  const { compact, detail } = await probe();
  for (const page of [compact, detail]) expect(page.quietWatches).toEqual({ hours: 24, counts: {}, files: [] });
  const { compact: c, detail: d, regular: r, tight } = await probe("quiet");
  // With no room at all, the counts and both paths stay, and the paths are not listed as a list that was cut.
  expect(tight.projection.overTarget).toBe(true); expect(tight.projection.lists["quietWatches.files"]).toBeUndefined();
  for (const page of [c, d, r, tight]) {
    expect(page.quietWatches.hours).toBe(24);
    expect(page.quietWatches.counts).toEqual({ stress: 1, "old-coin": 2 });
    expect(page.quietWatches.files.map((f: string) => f.split("/").slice(-2).join("/"))).toEqual(["watch-quiet/2026-09-30.jsonl", "watch-quiet/2026-10-01.jsonl"]);
    expect(page.quietWatches.files.every((f: string) => f.startsWith("/"))).toBe(true);
    expect(JSON.stringify(page)).not.toContain("Synthetic quiet line");
  }
});

test("multibyte owner text stays whole while the bound measures encoded bytes", async () => {
  const {compact:c, owner} = await probe("unicode");
  expect(Buffer.byteLength(owner)).toBeGreaterThan(owner.length + 10000);
  expect(c.ownerContext).toBe(owner);
  expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(c.projection.targetBytes);
  expect(c.projection.overTarget).toBe(false);
  expect(Object.keys(c).slice(0, 3)).toEqual(["warningSigns", "stateProjection", "weekly"]);
  expect(c.warningSigns).toEqual({ on: [] });
  expect(c.weekly.text).toContain("Synthetic weekly page:");
});

test("warning signs come first and whole even at a zero byte target, with corrupt desk-view reported", async () => {
  const { compact: c, detail: d, regular: r } = await probe("signs");
  for (const page of [c, d, r]) expect(Object.keys(page)[0]).toBe("warningSigns");
  expect(c.warningSigns).toEqual(d.warningSigns);
  expect(c.warningSigns.on.map((s: { id: string }) => s.id)).toEqual(["syn-supply"]);
  for (const part of ["Fictional supply squeeze", "2026-09-20", "https://example.com/fic"]) expect(c.warningSigns.on[0].line).toContain(part);
  expect(typeof c.warningSigns.note).toBe("string");
  expect(Object.keys(c.projection.lists ?? {}).filter(k => k.startsWith("warningSigns"))).toEqual([]);
  const corrupt = await probe("signs-corrupt");
  expect(corrupt.compact.warningSigns.errors).toHaveLength(1);
  expect(corrupt.compact.warningSigns.errors[0].path).toBe("desk-view.json");
});

test("the outside calendar stays whole at a zero byte target and reads linked companies from the saved calendar only", async () => {
  const { compact: c, detail: d, regular: r, network } = await probe("outside");
  for (const page of [c, r]) expect(page.outsideDates).toEqual(d.outsideDates);
  expect(c.outsideDates.days).toBe(14);
  expect(c.outsideDates.rows.map((row: { id: string }) => row.id)).toEqual(["syn-supplier-day", "syn-chain:SYNR"]);
  expect(c.outsideDates.rows[1]).toMatchObject({ date: "2026-10-08", status: "expected", who: "SYNR", read: "2026-09-30" });
  expect(c.outsideDates.uncovered).toEqual(["SYNQ"]);
  expect(Object.keys(c.projection.lists ?? {}).filter(k => k.startsWith("outsideDates"))).toEqual([]);
  expect(c.projection.overTarget).toBe(true);
  expect(network).toBe(0);
});

test("bounded handoff keeps exact context, critical triggers, honest errors and retrievable evidence", async () => {
  const {compact:c,detail:d,owner,sourceUnchanged,state,network} = await probe();
  expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(c.projection.targetBytes);
  expect(c.projection.overTarget).toBe(false);
  expect(c.ownerContext).toBe(owner); expect(d.ownerContext).toBe(owner);
  expect(c.ownerMode).toMatchObject({mode:"active",until:"2026-10-02"});
  expect(c.account).toBe("unavailable"); expect(c.setupNotes.join(" ")).toContain("Synthetic broker unavailable");
  expect(sourceUnchanged).toBe(true); expect(state.lastSessionAt).toBeUndefined(); expect(network).toBe(0);
  for(const [field,rows,all] of [["notes",c.notes,d.notes],["ideasLogged",c.ideasLogged,d.ideasLogged],["openIdeas",c.openIdeas.ideas,d.openIdeas.ideas]] as const) {
    expect(c.projection[field]).toEqual({total:all.length,returned:rows.length,omitted:all.length-rows.length});
    expect(rows.length).toBeGreaterThan(0); expect(rows.length).toBeLessThan(all.length);
  }
  expect(c.openIdeas.ideas[0].id).toBe("idea-99"); expect(c.ideasLogged[0].id).toBe("idea-99");
  expect(c.notes).toHaveLength(8); expect(c.ideasLogged).toHaveLength(8); expect(c.openIdeas.ideas).toHaveLength(10);
  for(const row of [...c.ideasLogged,...c.openIdeas.ideas]) expect(Object.keys(row).sort()).toEqual(["action","createdAt","deskView","id","symbol"]);
  expect(c.notes.every((n:any)=>n.body===undefined)).toBe(true);
  expect(c.ownerMode).toEqual(d.ownerMode);
  expect(c.notes.some((n:any)=>n.headline!==undefined)).toBe(true);
  expect(c.priceWatch.plans.filter((p:any)=>p.kind==="close_below").length).toBe(5);
  expect(c.projection.priceWatch.criticalReturned).toBe(5);
  expect(d.notes.find((n:any)=>n.file===c.notes[0].file).body).toBe("I am trading this week.");
  const research = c.notes.find((n:any)=>n.source==="background");
  expect(d.notes.find((n:any)=>n.file===research.file).body.length).toBeGreaterThan(4000);
  expect(d.ideasLogged[0].thesis.length).toBeGreaterThan(4000);
  expect(d.ideasLogged.some((i:any)=>i.id==="older-open")).toBe(false);
  expect(d.openIdeas.ideas.find((i:any)=>i.id==="older-open").decision.thesis.length).toBeGreaterThan(4000);
  expect(d.priceWatch.plans.length).toBe(d.priceWatch.total);
});

test("a long owner-mode note keeps its first 1000 characters and counts omitted characters exactly", async () => {
  const { compact, detail } = await probe("mode-long");
  expect(detail.ownerMode.note.body.length).toBeGreaterThan(1000);
  expect(compact.ownerMode.note).toEqual({ ...detail.ownerMode.note,
    body: detail.ownerMode.note.body.slice(0, 1000),
    bodyOmittedCharacters: detail.ownerMode.note.body.length - 1000 });
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(compact.projection.targetBytes);
  expect(compact.projection.overTarget).toBe(false);
});

test("owner context alone above the ceiling is whole and explicitly over target", async () => {
  const {compact:c,owner} = await probe("floor");
  expect(c.ownerContext).toBe(owner); expect(c.projection.overTarget).toBe(true);
  expect(JSON.stringify(c).length).toBeGreaterThan(55000);
  expect(c.projection.priceWatch).toMatchObject({returned:0,criticalReturned:0});
  expect(c.projection.detail).toContain("detail=true");
});

function counts(total: number, returned: number) { return { total, returned, omitted: total-returned }; }

for (const mode of ["alarms", "alarm-floor", "alarm-ceiling", "alarm-integrity", "alarm-malformed"]) test(`unresolved deliveries are listed compactly with full records one call away: ${mode}`, async () => {
  const { compact, detail, regular, sourceUnchanged, state, nonPeekState, network, incidentCount } = await probe(mode);
  expect(sourceUnchanged).toBe(true); expect(network).toBe(0);
  expect(state.lastSessionAt).toBeUndefined(); expect(nonPeekState.lastSessionAt).toBe("2026-10-01T15:00:00.000Z");
  expect(detail.alarmDelivery.unresolved).toHaveLength(incidentCount);
  for (const result of [compact, regular]) {
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(result.projection.targetBytes);
    expect(result.projection.overTarget).toBe(false);
    const rows = result.alarmDelivery.unresolved;
    expect(result.projection.alarmDelivery).toEqual(counts(incidentCount,rows.length));
    expect(result.projection.detail).toContain("detail=true");
    if(mode!=="alarm-ceiling") expect(rows).toHaveLength(incidentCount);
    else expect(rows.length).toBeLessThan(incidentCount);
    for (const row of rows) {
      expect(row).toMatchObject({ symbol:"SYN",kind:"close",when:"2026-09-01T20:00:00.000Z",delivery:"uncertain",outstanding:"confirm delivery" });
      expect(row.id).toMatch(/^alarm-delivery-/); expect(row.level).toBeGreaterThanOrEqual(100);
      expect(row.packet).toBeUndefined(); expect(row.history).toBeUndefined();
    }
    expect(result.alarmDelivery.warning).toContain("may not have reached you on Telegram");
  }
  for(const result of [compact,detail,regular]) {
    expect(result.alarmDelivery.status).toBe(["alarm-integrity","alarm-malformed"].includes(mode)?"incomplete":"complete");
    if(["alarm-integrity","alarm-malformed"].includes(mode)) expect(result.alarmDelivery.errors.join(" ")).toContain("health is unknown");
  }
  expect(compact.alarmDelivery).toEqual(regular.alarmDelivery);
  for(const row of detail.alarmDelivery.unresolved) {
    expect(row).toMatchObject({symbol:"SYN",observedPrice:93,observedAt:"2026-09-01T20:00:00.000Z",expiresAt:"2026-09-02T20:00:00.000Z",recoveryState:"uncertain",attempts:1,outcome:"uncertain",escalation:"unclaimed"});
    expect(row.packet.decision).toBeDefined(); expect(row.history.length).toBeGreaterThanOrEqual(3);
  }
  expect(compact.priceWatch.receipts).toEqual([]); expect(detail.priceWatch.receipts).toHaveLength(50);
  if(mode==="alarm-malformed") expect(compact.alarmDelivery.invalidRecords).toHaveLength(1);
});

for (const mode of ["reads", "read-floor", "read-ceiling", "read-malformed", "read-backlog", "read-multi", "read-zone"]) test(`unresolved reads list compact evidence and preserve recent items: ${mode}`, async () => {
  const { compact, detail, regular, readCount, readsUnchanged, sourceUnchanged, network } = await probe(mode);
  expect(readsUnchanged).toBe(true); expect(sourceUnchanged).toBe(true); expect(network).toBe(0);
  expect(detail.alarmReads.unresolved).toHaveLength(readCount);
  for (const result of [compact,regular]) {
    const rows = result.alarmReads.unresolved;
    expect(result.projection.alarmReads).toEqual(counts(readCount,rows.length));
    if(mode!=="read-ceiling") expect(rows).toHaveLength(readCount);
    else {
      expect(rows.length).toBeLessThan(readCount);
      expect(result.projection.overTarget).toBe(false);
      expect(result.projection.notes.returned).toBe(3);
      expect(result.projection.ideasLogged.returned).toBe(3);
    }
    for(const row of rows) {
      expect(row.kind).toBe("alarm_read"); expect(row.id).toMatch(/^read-/);
      expect(row.delivery).toBeDefined(); expect(row.outstanding).toMatch(/^read /);
      expect(row.evidence[0]).toMatchObject({symbol:"SYN",kind:"buy"});
      expect(row.evidence[0].level).toBeGreaterThanOrEqual(100);
      expect(row.alarmText).toBeUndefined(); expect(row.completionLine).toBeUndefined();
      if(mode==="read-multi") expect(row.evidence[1]).toEqual({symbol:"SYNT",kind:"trim",level:73});
      if(mode==="read-zone") expect(row.evidence[1]).toEqual({symbol:"SYNT",kind:"buy",entryMin:91,entryMax:95});
    }
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(result.projection.targetBytes);
  }
  for(const result of [compact,detail,regular]) {
    expect(result.alarmReads.status).toBe(mode==="read-malformed"?"incomplete":"complete");
    expect(JSON.stringify(result.alarmReads)).not.toContain("private-chat"); expect(JSON.stringify(result.alarmReads)).not.toContain("private-generation");
  }
  expect(detail.alarmReads.unresolved[0]).toMatchObject({completionLine:"No read: delivery is unconfirmed. Reply here to get one.",alarmText:"Synthetic accepted agreed alarm.",evidence:[{symbol:"SYN",action:"buy",level:100,observedPrice:93,observedAt:"2026-10-01T13:59:00Z"},...(mode==="read-multi"?[{symbol:"SYNT",action:"trim",level:73,observedPrice:72,observedAt:"2026-10-01T13:58:00Z"}]:[]),...(mode==="read-zone"?[{symbol:"SYNT",action:"buy",entryMin:91,entryMax:95,observedPrice:93,observedAt:"2026-10-01T13:58:00Z"}]:[])]});
  expect(compact.alarmReads).toEqual(regular.alarmReads);
  if(mode==="read-malformed") expect(compact.alarmReads.errors.join(" ")).toContain("coverage is unknown");
});

test("large research and chapter lists fit with whole owner and Book first page, exact counts and all recent alarms", async () => {
  const r = await probe("book-lists");
  expect(r.sizes.compact).toBeLessThanOrEqual(r.projection.targetBytes); expect(r.sizes.regular).toBeLessThanOrEqual(r.projection.targetBytes);
  expect(r.projection.overTarget).toBe(false); expect(r.wholeOwner).toBe(true); expect(r.wholeBook).toBe(true);
  expect(r.firstPageCharacters).toBeGreaterThan(5800); expect(r.totals.alarms).toBe(85);
  expect(r.projection.alarmDelivery).toEqual(counts(85,r.lists.alarms.length));
  const recent = Array.from({length:24},(_,i)=>new Date(Date.parse("2026-10-01T15:00:00Z")-(24-i)*3600_000).toISOString()).reverse();
  expect(recent.every(d=>r.lists.alarms.includes(d))).toBe(true);
  expect(r.lists.alarms).toEqual(r.lists.alarms.toSorted().reverse());
  for(const key of ["notes","ideasLogged","openIdeas"]) expect(r.projection[key]).toEqual(counts(r.totals[key],r.lists[key].length));
  expect(r.lists.notes[0]).toContain("owner-mode-active");
  expect(r.projection.detail).toContain("read_notes"); expect(r.projection.detail).not.toContain("source=background"); expect(r.projection.detail).toContain("until");
  expect(r.sourceUnchanged).toBe(true); expect(r.network).toBe(0); expect(r.state.lastSessionAt).toBeUndefined();
});

for(const mode of ["watch-backlog","watch-floor"]) test(`compact watches keep critical rows and trim the remainder before activity floors: ${mode}`, async () => {
  const {compact:c,detail:d,regular} = await probe(mode);
  const rows = c.priceWatch.plans;
  const protectedIds = d.priceWatch.plans.filter((p:any)=>p.decision.marketWatch).map((p:any)=>p.decision.id);
  expect(protectedIds.every((id:string)=>rows.some((p:any)=>p.id===id))).toBe(true);
  expect(rows.filter((p:any)=>p.critical)).toHaveLength(5);
  expect(c.projection.priceWatch).toMatchObject(counts(d.priceWatch.total,rows.length));
  for(const row of rows) {
    expect(row).toMatchObject({symbol:"SYN",delivery:["not_queued"]});
    expect(row.kind).toBeDefined(); expect(row.trigger).toBeDefined(); expect(row.when).toBeDefined(); expect(row.outstanding).toBeDefined();
    expect(row.decision).toBeUndefined();
  }
  expect(regular.priceWatch).toEqual(c.priceWatch);
  expect(rows.length).toBeLessThan(d.priceWatch.total); expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(c.projection.targetBytes);
  expect(c.notes).toHaveLength(8); expect(c.ideasLogged).toHaveLength(8); expect(c.openIdeas.ideas).toHaveLength(10);
});

test("an old delivery linked to a critical watch survives oldest-first trimming", async () => {
  const {compact:c,detail:d} = await probe("alarm-critical");
  expect(c.alarmDelivery.unresolved.length).toBeLessThan(300);
  const old = c.alarmDelivery.unresolved.find((r:any)=>r.when==="2026-08-01T20:00:00.000Z");
  expect(old).toMatchObject({critical:true,symbol:"SYN",kind:"close",level:80,delivery:"uncertain"});
  expect(c.priceWatch.plans.find((p:any)=>p.id==="watch-0").delivery).toEqual(["uncertain"]);
  expect(d.alarmDelivery.unresolved).toHaveLength(300);
  expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThanOrEqual(c.projection.targetBytes);
});


test("about 40k of protected context keeps current earnings and compact activity pointers", async () => {
  const r = await probe("context-floor");
  expect(r.ownerCharacters+r.firstPageCharacters).toBeGreaterThan(38800);
  expect(r.ownerCharacters+r.firstPageCharacters).toBeLessThan(41000);
  expect(r.wholeOwner).toBe(true); expect(r.wholeBook).toBe(true);
  expect(r.sizes.compact).toBeLessThanOrEqual(r.projection.targetBytes); expect(r.projection.overTarget).toBe(false);
  expect(r.projection.notes).toEqual(counts(21,r.lists.notes.length));
  expect(r.lists.notes.length).toBeGreaterThanOrEqual(3);
  // The projection no longer carries outside dates or note rows, which leaves room for an open idea or two.
  expect(r.projection.ideasLogged).toEqual(counts(100,3)); expect(r.projection.openIdeas).toEqual(counts(101,r.lists.openIdeas.length));
  expect(r.lists.ideasLogged).toEqual(Array.from({length:3},(_,i)=>`idea-${99-i}`));
  expect([1,2]).toContain(r.lists.openIdeas.length);
  expect(r.projection.lists["holdingEarningsNext10d"]).toEqual(counts(8,8));
  expect(r.lists.earnings.filter((e:any)=>e.date==="2026-10-02")).toHaveLength(4);
  expect(r.lists.earnings[0]).toEqual({symbol:"SYN0",date:"2026-10-02",dateStatus:"confirmed",time:"after_close",fiscal:"2026Q3"});
  expect(r.earningsDetail[0]).toMatchObject({issuerTiming:{printedTime:"22:00",printedZone:"CET",status:"ambiguous"}});
  expect(r.lists.earnings[1]).toMatchObject({dateStatus:"estimated",time:"before_open",fiscal:"2026Q3"});
  expect(r.lists.bought).toEqual(["SYNA","SYNB","SYNC","SYND"]); expect(r.lists.sold).toEqual(["SYNE","SYNF"]);
  expect(r.projection.lists["ownerTradingLast7d.bought"]).toEqual(counts(4,4)); expect(r.projection.lists["ownerTradingLast7d.sold"]).toEqual(counts(2,2));
  expect(r.projection.lists.standingPlans).toEqual(counts(1,1)); expect(r.lists.plans[0].thisWeek).toMatchObject({status:"unknown",canConfirmGrossBuyAbsence:false});
  expect(r.lists.plans[0].table).toBeUndefined(); expect(r.lists.criticalWatches).toBe(5);
  expect(r.sourceUnchanged).toBe(true); expect(r.network).toBe(0);
});

test("protected context above an explicit target is whole and reports its unavoidable floor", async () => {
  const r = await probe("context-ceiling");
  expect(r.sizes.compact).toBeGreaterThan(r.projection.targetBytes); expect(r.wholeOwner).toBe(true); expect(r.wholeBook).toBe(true);
  expect(r.projection.overTarget).toBe(true);
  expect(r.projection.lists["holdingEarningsNext10d"]).toEqual(counts(8,0));
});

test("an oversized earnings list obeys the ceiling while the newest notes and logged ideas remain available", async () => {
  const r = await probe("context-earnings");
  expect(r.sizes.compact).toBeLessThanOrEqual(r.projection.targetBytes); expect(r.wholeOwner).toBe(true); expect(r.wholeBook).toBe(true);
  expect(r.projection.overTarget).toBe(false); expect(r.projection.lists["holdingEarningsNext10d"].omitted).toBeGreaterThan(0);
  expect(r.projection.notes.returned).toBe(3); expect(r.projection.ideasLogged.returned).toBe(3); expect(r.projection.openIdeas.returned).toBe(0);
  expect(r.lists.notes).toEqual(r.newestNoteFiles);
  expect(r.lists.ideasLogged).toEqual(["idea-99","idea-98","idea-97"]);
  expect(r.lists.criticalWatches).toBe(0);
  expect(r.projection.cut.p3).toBe(["holdingEarningsNext10d", "standingPlans", "ownerTradingLast7d.bought", "ownerTradingLast7d.sold"]
    .reduce((n, name) => n + r.projection.lists[name].omitted, 0));
});

test("another 20,000 owner bytes grow the target without displacing returned lists", async () => {
  const r = await probe("growth");
  expect(r.allowance).toBe(50_000);
  expect(r.before.targetBytes).toBe(r.protectedBytes + r.allowance);
  expect(r.after.targetBytes).toBe(r.before.targetBytes + 20_000);
  expect(r.sameLists).toBe(true);
  expect(r.after.cut).toEqual(r.before.cut);
});

test("cut counts record each removed row by priority and remain zero without pressure", async () => {
  const { roomy, tight } = await probe("growth");
  expect(roomy.cut).toEqual({ p0: 0, p1: 0, p2: 0, p3: 0 });
  const removed = ["notes", "ideasLogged", "openIdeas", "priceWatch", "alarmDelivery", "alarmReads"]
    .reduce((n, name) => n + roomy[name].returned - tight[name].returned, 0)
    + Object.keys(roomy.lists).reduce((n, name) => n + roomy.lists[name].returned - tight.lists[name].returned, 0);
  expect(Object.values(tight.cut).reduce((n: number, value) => n + Number(value), 0)).toBe(removed);
  expect(tight.cut.p0).toBeGreaterThan(0);
  expect(tight.cut.p1).toBe(20);
  expect(tight.cut.p2).toBeGreaterThanOrEqual(roomy.priceWatch.criticalReturned);
  expect(tight.overTarget).toBe(true);
});

test("every note of the last 24 hours is listed, newest first, even when background notes outnumber the interactive ones", async () => {
  const { thirty, sets } = await probe("notes-day");
  expect(thirty.files).toEqual(sets.thirty);
  expect(thirty.counts).toEqual(counts(30, 30));
});

test("a target smaller than the last 24 hours' note rows cuts none of them and reports the floor", async () => {
  const { thirtyTight, sets } = await probe("notes-day");
  expect(thirtyTight.rowBytes).toBeGreaterThan(thirtyTight.targetBytes);
  expect(thirtyTight.files).toEqual(sets.thirty);
  expect(thirtyTight.counts).toEqual(counts(30, 30));
  expect(thirtyTight.overTarget).toBe(true);
});

test("fewer than eight notes in the last 24 hours fill up with older ones, which alone give way under pressure", async () => {
  const { mixed, mixedTight, sets } = await probe("notes-day");
  expect(mixed.files).toEqual(sets.mixed.slice(0, 8));
  expect(mixed.counts).toEqual(counts(22, 8));
  expect(mixedTight.files).toEqual(sets.mixed.slice(0, 3));
  expect(mixedTight.counts).toEqual(counts(22, 3));
});

test("notes between 24 and 25 hours old are kept as rows of the day, and older ones are not", async () => {
  const { marginTight, sets } = await probe("notes-day");
  expect(marginTight.files).toEqual(sets.margin.slice(0, 4));
  expect(marginTight.counts).toEqual(counts(9, 4));
  expect(marginTight.overTarget).toBe(true);
});

test("above 100 notes in a day, only the oldest plain background notes give way", async () => {
  const { busy, sets } = await probe("notes-day");
  type Row = { file: string; source: string; bookImpact: string | null };
  const plain = (sets.busy as Row[]).filter(n => n.source === "background" && n.bookImpact === null);
  const dropped = new Set(plain.slice(-30).map(n => n.file));
  expect(busy.files).toHaveLength(100);
  expect(busy.files).toEqual((sets.busy as Row[]).map(n => n.file).filter(file => !dropped.has(file)));
  for (const n of (sets.busy as Row[]).filter(n => n.source === "interactive" || n.bookImpact !== null)) expect(busy.files).toContain(n.file);
  expect(busy.counts).toEqual(counts(130, 100));
});

test("the default target grows by the last 24 hours' note rows, so the other lists still fit", async () => {
  const { none, thirty } = await probe("notes-day");
  expect(thirty.rowBytes).toBeGreaterThan(0);
  expect(thirty.targetBytes).toBe(none.targetBytes + thirty.rowBytes);
  expect(thirty.others).toBe(none.others);
  expect(thirty.overTarget).toBe(false);
});

test("the notes hint names only read_notes calls the tool accepts", async () => {
  const { thirty } = await probe("notes-day");
  expect(thirty.detail).not.toContain("source=background");
  expect(thirty.detail).toContain("read_notes(query=file)");
  expect(thirty.detail).toContain("read_notes(since,until,limit=20)");
  expect(thirty.detail).toContain("Ideas: ideasLogged names every idea logged after the returned since and inside the last 24 hours");
});

test("every idea logged in the last 24 hours stays, even with no room at all", async () => {
  const { twelveTight, sets } = await probe("ideas-day");
  expect(twelveTight.ids).toEqual(sets.twelve);
  expect(twelveTight.counts).toEqual(counts(12, 12));
  expect(twelveTight.overTarget).toBe(true);
});

test("ideas between 24 and 25 hours old stay with no room, and only they", async () => {
  const { marginTight, sets } = await probe("ideas-day");
  expect(marginTight.ids).toEqual(sets.margin.slice(0, 4));
  expect(marginTight.counts).toEqual(counts(9, 4));
});

test("above 100 ideas in a day, the oldest background ones are left out and the counts stay honest", async () => {
  const { busy, sets } = await probe("ideas-day");
  // Walk from the oldest: background ideas give way until 100 remain; interactive ones always stay.
  let drop = sets.busy.length - 100;
  const kept = [...sets.busy].reverse().filter((i: any) => i.source !== "background" || drop-- <= 0).reverse().map((i: any) => i.id);
  expect(busy.ids).toEqual(kept);
  expect(busy.counts).toEqual(counts(130, 100));
  expect(sets.busy.filter((i: any) => i.source === "interactive").every((i: any) => busy.ids.includes(i.id))).toBe(true);
});

test("without an explicit since, a weeks-old saved mark looks back three days at most", async () => {
  const r = await probe("since-cap");
  const now = Date.parse("2026-10-01T15:00:00Z");
  expect(r.stateAfter).toBe(r.mark);
  expect(Date.parse(r.plainSince)).toBeGreaterThanOrEqual(now - 3 * 864e5);
  expect(r.plainTitles).toContain("FICX one day");
  expect(r.plainTitles).not.toContain("FICX ten days");
  expect(r.explicitSince).toBe(r.mark);
  expect(r.explicitTitles).toContain("FICX ten days");
  expect(r.explicitTitles).toContain("FICX one day");
});
