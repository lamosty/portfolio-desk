// Shared read-only note classification used by the HTTP route and Today view.
type NoteLike = { title: string; createdAt: string; source: string; job?: string };
export function isAlert(note: NoteLike): boolean;
export function isMorningReport(note: NoteLike): boolean;
export function sortNotes<T extends NoteLike>(notes: readonly T[]): T[];
export function reportAlerts<T extends NoteLike>(notes: readonly T[], report: T | undefined): { current: T[]; earlier: T[] };
