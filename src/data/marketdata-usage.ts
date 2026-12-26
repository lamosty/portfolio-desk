/** Monitoring only. Enforcement retains its existing conservative debit/reservation rules. */
export type MarketDataJob = { source: "runner"; job: string; runId: string };
export type LedgerRow = { at: string; id?: string; reserved?: number; expectedCredits?: number; consumed?: number | null; remaining?: number | null; reset?: string; path?: string; purpose?: "outage-bars" | "collection-bars" | "analyst"; providerDay?: string; attribution?: MarketDataJob };
export type ProviderRow = { observedAt: string; remaining?: number | null; resetsAt?: string | null; consumed?: number | null; deskRequestId?: string };

export function validMarketDataJob(value: unknown): value is MarketDataJob {
  if (!value || typeof value !== "object") return false;
  const v = value as MarketDataJob;
  return v.source === "runner" && typeof v.job === "string" && v.job.length <= 80
    && /^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/.test(v.job)
    && typeof v.runId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.runId);
}

const credits = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export const MARKETDATA_RESERVATION_TTL_MS = 120_000;
/** The usage report warns when the rolling 24-hour use passes this line. */
export const MARKETDATA_USAGE_WARNING = 7500;

export function marketDataUsage(desk: LedgerRow[], shared: ProviderRow[], now: number) {
  const cutoff = now - 86400_000;
  const inWindow = (at: string) => Date.parse(at) >= cutoff && Date.parse(at) <= now;
  const reservations = new Map<string, LedgerRow>(), settlements = new Map<string, LedgerRow>();
  const anonymous: LedgerRow[] = [];
  for (const row of desk) {
    if (Date.parse(row.at) > now) continue;
    if (row.reserved) { if (row.id) reservations.set(row.id, row); }
    else if (row.id) settlements.set(row.id, row);
    else anonymous.push(row);
  }
  const mirrors = new Map<string, ProviderRow>(), other: ProviderRow[] = [];
  let duplicateMirrors = 0;
  for (const row of shared) {
    if (Date.parse(row.observedAt) > now) continue;
    if (!row.deskRequestId) other.push(row);
    else {
      if (mirrors.has(row.deskRequestId)) duplicateMirrors++;
      mirrors.set(row.deskRequestId, row);
    }
  }
  type Group = { job: string | null; attribution: "runner" | "unattributed"; consumedCredits: number; deskConsumedCredits: number; sharedOnlyConsumedCredits: number; unknownDebitRequests: number; inFlightReservedCredits: number; staleReservedCredits: number };
  const groups = new Map<string, Group>();
  const group = (a?: MarketDataJob) => {
    const job = validMarketDataJob(a) ? a.job : null, key = job ?? "";
    if (!groups.has(key)) groups.set(key, { job, attribution: job ? "runner" : "unattributed", consumedCredits: 0, deskConsumedCredits: 0, sharedOnlyConsumedCredits: 0, unknownDebitRequests: 0, inFlightReservedCredits: 0, staleReservedCredits: 0 });
    return groups.get(key)!;
  };
  let mirroredDeskObservations = 0, outsideEnforcementConsumedCredits = 0;
  const debit = (at: string, consumed: unknown, deskRow?: LedgerRow, attribution?: MarketDataJob) => {
    if (!inWindow(at)) return;
    const g = group(attribution);
    if (!credits(consumed)) { g.unknownDebitRequests++; return; }
    g.consumedCredits += consumed;
    if (deskRow) {
      g.deskConsumedCredits += consumed;
      if (deskRow.purpose === "outage-bars" && deskRow.providerDay) outsideEnforcementConsumedCredits += consumed;
    } else g.sharedOnlyConsumedCredits += consumed;
  };
  for (const row of [...anonymous, ...settlements.values()]) {
    const mirror = row.id ? mirrors.get(row.id) : undefined;
    if (mirror) { mirrors.delete(row.id!); if (inWindow(row.at)) mirroredDeskObservations++; }
    // Prefer the charged request. A mirror may recover a missing header, never add a bill.
    const consumed = credits(row.consumed) ? row.consumed : mirror?.consumed;
    debit(row.at, consumed, row, row.attribution ?? (row.id ? reservations.get(row.id)?.attribution : undefined));
  }
  for (const row of [...other, ...mirrors.values()]) {
    const reservation = row.deskRequestId ? reservations.get(row.deskRequestId) : undefined;
    debit(row.observedAt, row.consumed, reservation, reservation?.attribution);
  }
  for (const [id, row] of reservations) {
    if (settlements.has(id) || mirrors.has(id) || !inWindow(row.at)) continue;
    const g = group(row.attribution), amount = credits(row.reserved) ? row.reserved : 1;
    if (now - Date.parse(row.at) < MARKETDATA_RESERVATION_TTL_MS) g.inFlightReservedCredits += amount;
    else g.staleReservedCredits += amount;
  }
  const byJob = [...groups.values()].sort((a, b) => b.consumedCredits - a.consumedCredits || (a.job ?? "").localeCompare(b.job ?? ""));
  const sum = (key: keyof Omit<Group, "job" | "attribution">) => byJob.reduce((n, g) => n + g[key], 0);
  const consumedCredits = sum("consumedCredits");
  return {
    from: new Date(cutoff).toISOString(), through: new Date(now).toISOString(),
    consumedCredits, deskConsumedCredits: sum("deskConsumedCredits"), sharedOnlyConsumedCredits: sum("sharedOnlyConsumedCredits"),
    unclassifiedConsumedCredits: groups.get("")?.consumedCredits ?? 0,
    unknownDebitRequests: sum("unknownDebitRequests"), inFlightReservedCredits: sum("inFlightReservedCredits"), staleReservedCredits: sum("staleReservedCredits"),
    outsideEnforcementConsumedCredits, byJob, warningThreshold: MARKETDATA_USAGE_WARNING, warning: consumedCredits > MARKETDATA_USAGE_WARNING,
    coverage: {
      scope: "Known charged requests in the desk ledger and shared legacy provider ledger, with desk mirrors counted once. This is a lower bound on provider-account consumption, not a complete account bill or an atomic account-wide cap.",
      attribution: "Only runner-labelled requests identify a job. Old, native and legacy requests remain unclassified; shared-ledger job-run deltas and balance movements are never assigned to jobs.",
      enforcement: "usedLast24h remains the desk enforcement counter: unknown debits and stale reservations count their expected cost (one for legacy requests); outage debits with a provider day are excluded. Monitoring includes their known charges and shared legacy charges, and separates unconfirmed amounts.",
      windows: "Inclusive rolling 24-hour request timestamps, independent of the provider reset window. Provider balance/reset/as-of fields describe the latest reconciled daily balance, not this rolling sum. Missing headers or reset mismatches cannot establish zero usage.",
      sources: "All parsed retained desk rows and the newest two available UTC-date shared ledger files. Readers skip malformed/partial lines; their costs are unknown. Unlogged requests, older/missing shared files and balance-only movements cannot be reconstructed. Reservations older than this rolling window are outside the summary.",
      deskRowsRead: desk.length, sharedRowsRead: shared.length,
      deskFirstAt: desk.map(r => r.at).filter(at => Number.isFinite(Date.parse(at)) && Date.parse(at) <= now).sort()[0] ?? null,
      sharedFirstAt: shared.map(r => r.observedAt).filter(at => Number.isFinite(Date.parse(at)) && Date.parse(at) <= now).sort()[0] ?? null,
      deskLatestAt: desk.map(r => r.at).filter(at => Number.isFinite(Date.parse(at)) && Date.parse(at) <= now).sort().at(-1) ?? null,
      sharedLatestAt: shared.map(r => r.observedAt).filter(at => Number.isFinite(Date.parse(at)) && Date.parse(at) <= now).sort().at(-1) ?? null,
      mirroredDeskObservations, duplicateMirrors,
    },
  };
}
