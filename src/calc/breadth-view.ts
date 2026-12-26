import type { breadthHistory } from "./breadth";

/** Limit returned evidence, keeping calculated coverage and all current facts intact. */
export function breadthView(breadth: ReturnType<typeof breadthHistory>, detail = false) {
  const { history, comparisons, ...current } = breadth;
  const returnedHistory = detail ? history : history.slice(-5);
  return {
    ...current,
    history: returnedHistory,
    ...(detail ? { comparisons } : {}),
    projection: {
      detail,
      requestedSessions: breadth.requestedSessions,
      calculatedSessions: history.length,
      returnedSessionsBasis: "calculated_history" as const,
      returnedHistoryRows: returnedHistory.length,
      omittedHistoryRows: history.length - returnedHistory.length,
      calculatedFrom: history[0]?.asOf ?? null,
      calculatedThrough: history.at(-1)?.asOf ?? null,
      returnedComparisonRows: detail ? comparisons.length : 0,
      omittedComparisonRows: detail ? 0 : comparisons.length,
    },
  };
}
