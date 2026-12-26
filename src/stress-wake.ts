/** Caller-owned, JSON-serializable state. Subjects never share a wake budget. */
export type StressWakeState = Record<string, { sent: number[]; queued: string[]; dropped: number }>;
export const STRESS_QUEUE_LIMIT = 100;
const TEN_MINUTES = 600_000, HOUR = 3_600_000;

export function validStressWake(value: unknown): value is StressWakeState {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(s =>
    s && Array.isArray(s.sent) && s.sent.every((t: unknown) => typeof t === "number" && Number.isFinite(t) && t >= 0)
    && Array.isArray(s.queued) && s.queued.length <= STRESS_QUEUE_LIMIT
    && s.queued.every((line: unknown) => typeof line === "string" && line.length <= 2000)
    && Number.isSafeInteger(s.dropped) && s.dropped >= 0);
}

export function queueStressWake(state: StressWakeState, subject: string, lines: string[]): StressWakeState {
  if (!subject || subject === "__proto__" || subject === "constructor" || subject === "prototype") throw new Error("Invalid wake subject.");
  const old = state[subject] ?? { sent: [], queued: [], dropped: 0 };
  const queued = [...old.queued, ...lines.filter(l => l.trim()).map(l => l.slice(0, 2000))];
  const excess = Math.max(0, queued.length - STRESS_QUEUE_LIMIT);
  return { ...state, [subject]: { sent: [...old.sent], queued: queued.slice(excess), dropped: old.dropped + excess } };
}

/** Reserve before delivery. An uncertain send counts, since it may have woken the lead. */
export function takeStressWake(state: StressWakeState, subject: string, now: number, urgent: string[] = []): { state: StressWakeState; message?: string } {
  const next = queueStressWake(state, subject, []), s = next[subject]!;
  s.sent = s.sent.filter(t => t > now - HOUR);
  if (!urgent.length && (!s.queued.length || s.sent.length >= 3 || s.sent.some(t => now - t < TEN_MINUTES))) return { state: next };
  const lines = [...urgent, ...s.queued];
  if (s.dropped) lines.push(`${s.dropped} older queued lines were dropped from the bounded queue.`);
  s.queued = []; s.dropped = 0; s.sent.push(now);
  return { state: next, message: lines.join("\n") };
}
