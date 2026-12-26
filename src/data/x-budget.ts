import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync, fsyncSync } from "node:fs";
import { join, resolve } from "node:path";
import { notifyJobLead } from "../level-notify";
import { parseTarget } from "../coplora-client";
import { deskTimeZone, config as deskConfig } from "../config";

const DAY = 86400000, UNIT = 10000;
export const X_BUDGET_SET = "bun scripts/x-budget.ts set --spent <usd> --balance <usd> --cap <usd> --auto-recharge on|off --as-of <ISO>";
export type XBudgetConfig = { cycleStartDay: number; capUsd: number; consoleSpendUsd: number; prepaidBalanceUsd: number; asOf: string; autoRecharge: boolean; archiveAllowanceUsd: number };
export type XAllowanceApproval = { by: string; at: string };
type Cost = { units: number; at: number; oneOff: boolean };
type Ledger = { heads: Map<string, number>; reservations: Map<string, any>; settlements: Map<string, any>; reconciled: Set<string>; counts: Map<string, any>; refusedCounts: Set<string>; external: Map<string, any> };
type Pending = { units: number; at: number; oneOff: boolean };
type Runtime = { pending: Record<string, Pending>; alerts: Record<string, { at: string; outcome: string; reason?: string }>; approvals: { words: string; at: string }[]; lastStatus?: unknown };
export type XBudgetStatus = { configured: boolean; cycleStart?: string; cycleEnd?: string; cycleDaysLeft?: number; roomUsd: number; ledgerSinceReadingUsd?: number; medianDailyFeedUsd?: number; protectedDailyFeedUsd?: number; feedReserveUsd: number; feedDaysLeft: number | null; oneOffSpendUsd: number; archiveAllowanceUsd?: number; alert?: string };
export type XBudgetDecision = { allowed: boolean; reason: string; message: string; budget: XBudgetStatus };
const cache = new Map<string, Ledger>();
const usd = (units: number) => Math.round(units) / UNIT;
const money = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e9 && Math.abs(n * UNIT - Math.round(n * UNIT)) < .0001;
const units = (n: number) => Math.round(n * UNIT);
const invalid = () => new Error("X spending budget or its private ledger is unavailable.");

export function xBudgetRoot(dataDir: string) {
  const seed = join(dataDir, "archive-seed.json");
  if (!existsSync(seed)) return resolve(dataDir);
  const saved = JSON.parse(readFileSync(seed, "utf8"));
  if (typeof saved.sourceDir !== "string" || !saved.complete || resolve(saved.sourceDir) === resolve(dataDir)) throw invalid();
  return resolve(saved.sourceDir);
}
const directory = (root: string) => join(root, "x-feed/private");
function privateRead(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const s = fstatSync(fd); if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.size > 16 * 1024 * 1024) throw invalid(); return JSON.parse(readFileSync(fd, "utf8")); }
  finally { closeSync(fd); }
}
function ensureDirectory(root: string) {
  mkdirSync(join(root, "x-feed"), { recursive: true, mode: 0o700 });
  mkdirSync(directory(root), { recursive: true, mode: 0o700 });
  for (const path of [join(root,"x-feed"),directory(root)]) { const st=lstatSync(path); if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o777)!==0o700)throw invalid(); }
}
function atomic(file: string, value: unknown) {
  if (existsSync(file)) privateRead(file);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  const fd=openSync(temp,constants.O_RDONLY|constants.O_NOFOLLOW);try{fsyncSync(fd)}finally{closeSync(fd)}
  renameSync(temp, file);
  const dir=openSync(resolve(file,".."),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(dir)}finally{closeSync(dir)}
}
function validConfig(c: any): c is XBudgetConfig {
  if (c && Object.hasOwn(c, "leadLink")) throw new Error("X budget lead now lives in desk.config.json lead; remove leadLink from x-feed/private/budget.json.");
  // cycleStartDay records the cycle day in force when the reading was saved; the live cycle follows xBillingCycleDay().
  return c && validCycleDay(c.cycleStartDay) && money(c.capUsd) && money(c.consoleSpendUsd) && money(c.prepaidBalanceUsd) && money(c.archiveAllowanceUsd)
    && typeof c.autoRecharge === "boolean" && typeof c.asOf === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(c.asOf) && Number.isFinite(Date.parse(c.asOf));
}
const validLeadLink = (link: unknown): link is string => typeof link === "string" && link.startsWith("https://") && !!parseTarget(link);
async function locked<T>(root: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  ensureDirectory(root);
  const file = join(directory(root), "budget.lock");
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const identity=fstatSync(fd);if(!identity.isFile()||identity.nlink!==1||identity.uid!==process.getuid?.()||(identity.mode&0o777)!==0o600){closeSync(fd);throw invalid()}
  const child = Bun.spawn(["flock", "-w", "5", `/proc/${process.pid}/fd/${fd}`, process.execPath, "-e", 'process.stdout.write("READY\\n"); await Bun.stdin.text();'], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const abort = () => child.kill(); signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted(); const reader = child.stdout.getReader(); const first = await reader.read(); reader.releaseLock();
    if (first.done || new TextDecoder().decode(first.value) !== "READY\n") throw invalid();
    return await work();
  } finally { signal.removeEventListener("abort", abort); child.stdin.end(); await child.exited; closeSync(fd); }
}
function emptyLedger(): Ledger { return { heads: new Map(), reservations: new Map(), settlements: new Map(), reconciled: new Set(), counts: new Map(), refusedCounts: new Set(), external: new Map() }; }
function ingest(ledger: Ledger, e: any) {
  if (e.type === "reserve") ledger.reservations.set(e.reservation.id, e.reservation);
  if (["response", "primary-author-response", "reference-response"].includes(e.type)) ledger.settlements.set(e.reservationId, e.settled);
  if (e.type === "request-reconciled") ledger.reconciled.add(e.reservationId);
  if (e.type === "run" && e.operatorAcknowledgement) {
    const a = e.operatorAcknowledgement; ledger.settlements.set(a.reservationId, { units: a.units, expectedUnits: a.units, at: a.at });
  }
  if (e.type === "archive-count-reserve") ledger.counts.set(e.id, e);
  if (e.type === "archive-count-response") ledger.settlements.set(e.reservationId, { units: 100, at: e.at });
  if (e.type === "archive-count-refused") ledger.refusedCounts.add(e.reservationId);
  if (e.type === "external-charge") ledger.external.set(e.charge.id, e.charge);
}
function readLedger(root: string) {
  const ledger = cache.get(root) ?? emptyLedger(); cache.set(root, ledger); if(cache.size>16)cache.delete(cache.keys().next().value!);
  const stores = [root], archives = join(root, "x-feed/archives");
  if (existsSync(archives)) for (const name of readdirSync(archives)) { const path = join(archives, name); if (lstatSync(path).isDirectory() && existsSync(join(path, "archive-seed.json"))) stores.push(path); }
  for (const store of stores) {
    const path = join(store, "x-feed/records"); if (!existsSync(path)) continue;
    const names = readdirSync(path).filter(n => /^\d{10}\.json$/.test(n)).sort();
    const prior = ledger.heads.get(store) ?? 0;
    if (names.length < prior) throw invalid();
    for (const name of names.slice(prior)) {
      const record = privateRead(join(path, name));
      if (record.version !== 1 || record.sequence !== Number(name.slice(0,10)) || !record.event || typeof record.event.type !== "string") throw invalid();
      ingest(ledger, record.event);
    }
    ledger.heads.set(store, names.length);
  }
  return ledger;
}
let dayFormat: Intl.DateTimeFormat | undefined;
const dateKey = (at: number) => (dayFormat ??= new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" })).format(new Date(at));
const utcDate = (s: string) => Date.parse(`${s}T00:00:00Z`);
function midnight(date: string) {
  let at = utcDate(date);
  for (let i=0;i<3;i++) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
    const p = Object.fromEntries(parts.map(p => [p.type,p.value]));
    const apparent = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`); at += utcDate(date) - apparent;
  }
  return at;
}
const validCycleDay = (day: unknown): day is number => Number.isSafeInteger(day) && (day as number) >= 1 && (day as number) <= 28;
/** The X API billing cycle's start day from desk.config.json `xFeed.billingCycleDay`; the 1st when absent. Days above 28 would skip short months. */
export function xBillingCycleDay(): number {
  const day = deskConfig().xFeed?.billingCycleDay ?? 1;
  if (!validCycleDay(day)) throw invalid();
  return day;
}
export function xBudgetCycle(now: number) {
  const today = dateKey(now), [year, month, day] = today.split("-").map(Number), startDay = xBillingCycleDay();
  const start = new Date(Date.UTC(year!, month! - 1 - (day! < startDay ? 1 : 0), startDay)).toISOString().slice(0,10);
  const a = new Date(utcDate(start)), end = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth()+1,startDay)).toISOString().slice(0,10);
  return { today, start, end, startAt: midnight(start), endAt: midnight(end), daysLeft: Math.ceil((utcDate(end)-utcDate(today))/DAY) };
}
function allCosts(ledger: Ledger, runtime: Runtime): Cost[] {
  const costs: Cost[] = [];
  for (const [id,r] of ledger.reservations) {
    delete runtime.pending[id]; if (ledger.reconciled.has(id)) continue;
    const settled = ledger.settlements.get(id);
    costs.push({ units: settled?.units ?? r.units, at: settled?.at ?? r.at, oneOff: !!r.archive || r.oneOff === true });
  }
  for (const [id,r] of ledger.counts) {
    delete runtime.pending[id]; if (ledger.refusedCounts.has(id)) continue;
    costs.push({ units: 100, at: ledger.settlements.get(id)?.at ?? r.at, oneOff: true });
  }
  for (const c of ledger.external.values()) costs.push({ units: c.units, at: c.recordedAt, oneOff: true });
  for (const p of Object.values(runtime.pending)) costs.push(p);
  if (costs.some(c => !Number.isSafeInteger(c.units) || c.units < 0 || !Number.isSafeInteger(c.at))) throw invalid();
  return costs;
}
function status(config: XBudgetConfig, costs: Cost[], now: number): XBudgetStatus {
  const cycle = xBudgetCycle(now), since = costs.filter(c => c.at >= Date.parse(config.asOf)).reduce((n,c)=>n+c.units,0);
  const capRoom = units(config.capUsd) - units(config.consoleSpendUsd) - since;
  const room = config.autoRecharge ? capRoom : Math.min(capRoom, units(config.prepaidBalanceUsd) - since);
  const days = new Map(Array.from({length:7},(_,i)=>[new Date(utcDate(cycle.today)-(i+1)*DAY).toISOString().slice(0,10),0]));
  for (const c of costs) if (!c.oneOff && days.has(dateKey(c.at))) days.set(dateKey(c.at),days.get(dateKey(c.at))!+c.units);
  const median = [...days.values()].sort((a,b)=>a-b)[3]!, protectedDaily = Math.ceil(median*1.2);
  return { configured:true,cycleStart:cycle.start,cycleEnd:cycle.end,cycleDaysLeft:cycle.daysLeft,roomUsd:usd(Math.max(0,room)),ledgerSinceReadingUsd:usd(since),medianDailyFeedUsd:usd(median),protectedDailyFeedUsd:usd(protectedDaily),feedReserveUsd:usd(protectedDaily*cycle.daysLeft),feedDaysLeft:protectedDaily ? Math.max(0,room)/protectedDaily : null,oneOffSpendUsd:usd(costs.filter(c=>c.oneOff&&c.at>=cycle.startAt&&c.at<cycle.endAt).reduce((n,c)=>n+c.units,0)),archiveAllowanceUsd:config.archiveAllowanceUsd };
}
const newRuntime = (): Runtime => ({ pending: {}, alerts: {}, approvals: [] });
export function xAllowanceApproval(by: string | undefined, at: string | undefined): XAllowanceApproval | undefined {
  if (by === undefined && at === undefined) return;
  if (!by || by.trim().length < 2 || by.length > 160 || /[\x00-\x1f]/.test(by) || !at || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(at) || !Number.isFinite(Date.parse(at))) throw invalid();
  return { by: by.trim(), at };
}
export async function setXBudget(dataDir: string, values: Omit<XBudgetConfig,"cycleStartDay"|"archiveAllowanceUsd">, signal = new AbortController().signal) {
  const root = xBudgetRoot(dataDir);
  return locked(root,signal,async()=>{
    const file = join(directory(root),"budget.json"), old = existsSync(file) ? privateRead(file) : undefined;
    if (old) validConfig(old);
    const config: XBudgetConfig = { cycleStartDay:xBillingCycleDay(), archiveAllowanceUsd:old?.archiveAllowanceUsd ?? 10, ...values };
    if (!validConfig(config) || Date.parse(config.asOf)>Date.now()+60000) throw invalid();
    atomic(file,config); return config;
  });
}
export async function guardXSpend(options: { dataDir: string; kind: "feed"|"one-off"; maximumSpendUsd?: number; requestId?: string; reserveUsd?: number; approval?: XAllowanceApproval; now?: number; signal?: AbortSignal; notify?: (text:string,signal:AbortSignal,leadLink:string)=>Promise<string> }): Promise<XBudgetDecision> {
  const root = xBudgetRoot(options.dataDir), signal=options.signal ?? new AbortController().signal, now=options.now ?? Date.now();
  let alertText: string | undefined, alertCycle: string | undefined, alertLead: string | undefined;
  const decision = await locked(root,signal,async()=>{
    const file=join(directory(root),"budget.json"), stateFile=join(directory(root),"budget-state.json");
    const runtime:Runtime=existsSync(stateFile)?privateRead(stateFile):newRuntime();
    if (!runtime.pending || !runtime.alerts || !Array.isArray(runtime.approvals)) throw invalid();
    let budget:XBudgetStatus={configured:false,roomUsd:0,feedReserveUsd:0,feedDaysLeft:null,oneOffSpendUsd:0};
    let reason="budget_unconfigured", message=`X paid work refused: configure its private budget with ${X_BUDGET_SET}.`, allowed=false;
    if (existsSync(file)) {
      const config=privateRead(file); if(!validConfig(config))throw invalid();
      const ledger=readLedger(root); budget=status(config,allCosts(ledger,runtime),now);
      const maximum=options.maximumSpendUsd ?? options.reserveUsd ?? 0, reserve=options.reserveUsd ?? 0;
      if(!money(maximum)||!money(reserve)||maximum<reserve||options.requestId!==undefined&&!/^[a-f0-9-]{36}$/.test(options.requestId)||reserve>0&&!options.requestId)throw invalid();
      const approval=options.approval && xAllowanceApproval(options.approval.by,options.approval.at);
      if(approval&&(Date.parse(approval.at)>now+60000||dateKey(Date.parse(approval.at))<budget.cycleStart!||dateKey(Date.parse(approval.at))>=budget.cycleEnd!))throw invalid();
      if(budget.roomUsd<=0||units(maximum)>units(budget.roomUsd)) { reason="room_exhausted";message="X paid work paused: cap or prepaid room is exhausted; update the console figures with bun scripts/x-budget.ts set."; }
      else if(options.kind==="one-off"&&units(maximum)+units(budget.feedReserveUsd)>units(budget.roomUsd)) { reason="feed_reserve";message="X one-off refused: its maximum spend would cut into the regular feed reserve."; }
      else if(options.kind==="one-off"&&units(budget.oneOffSpendUsd)+units(maximum)>units(config.archiveAllowanceUsd)&&!approval) { reason="archive_allowance";message="X one-off refused: cycle archive allowance exceeded; an explicit approval naming who and when is required."; }
      else {
        allowed=true;reason="allowed";message="X spending guard allows this request.";
        if(options.requestId) {
          if(ledger.reservations.has(options.requestId)||ledger.counts.has(options.requestId)||runtime.pending[options.requestId])throw invalid();
          runtime.pending[options.requestId]={units:units(reserve),at:now,oneOff:options.kind==="one-off"};
        }
        if(approval&&options.kind==="one-off") {
          const words=`${approval.by} approved exceeding the cycle archive allowance at ${approval.at}.`;
          if(!runtime.approvals.some(a=>a.words===words))runtime.approvals.push({words,at:new Date(now).toISOString()});
        }
      }
      if(options.kind==="feed"&&budget.protectedDailyFeedUsd!>0&&budget.roomUsd<3*budget.protectedDailyFeedUsd!&&!runtime.alerts[budget.cycleStart!]) {
        // Notification configuration must never disable the spending guard.
        const lead = deskConfig().lead;
        if (!validLeadLink(lead)) {
          runtime.alerts[budget.cycleStart!]={at:new Date(now).toISOString(),outcome:"failed",reason:"X budget alert lead is not configured; set lead in desk.config.json to an HTTPS Coplora conversation or chat link."};
        } else {
          runtime.alerts[budget.cycleStart!]={at:new Date(now).toISOString(),outcome:"attempted"}; alertCycle=budget.cycleStart!; alertLead=lead;
          alertText=`X feed prepaid/cap room is $${budget.roomUsd.toFixed(2)}, less than three buffered feed days. The feed uses a $${budget.protectedDailyFeedUsd!.toFixed(2)} daily reserve. Please ask the owner to top up or pass on fresh console figures. Auto-recharge is ${config.autoRecharge?"on":"off"}. Cycle ends ${budget.cycleEnd}.`;
        }
      }
    }
    const result={allowed,reason,message,budget}; runtime.lastStatus={...result,at:new Date(now).toISOString()}; atomic(stateFile,runtime);return result;
  });
  if(alertText) {
    // Persist the attempt before transport. Never retry an uncertain send, and
    // never route budget notices through the phone or Telegram.
    let outcome="uncertain";
    try { const result=await (options.notify ?? ((text,s,lead)=>notifyJobLead(lead,text,s)))(alertText,AbortSignal.any([signal,AbortSignal.timeout(15000)]),alertLead!); outcome=["accepted","failed","uncertain"].includes(result)?result:"uncertain"; } catch { /* attempted once */ }
    await locked(root,new AbortController().signal,async()=>{const file=join(directory(root),"budget-state.json"),runtime:Runtime=privateRead(file);if(runtime.alerts[alertCycle!]?.outcome==="attempted"){runtime.alerts[alertCycle!]!.outcome=outcome;atomic(file,runtime)}});
  }
  return decision;
}
