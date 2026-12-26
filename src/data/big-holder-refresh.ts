import { z } from "zod";
import { holderStateSchema, initializeHolderState, type BigHolderBook } from "../big-holders";
import type { OldCoinSources, OldCoinState } from "../old-coin-watch";

export const holderCheckSchema = z.object({ before: z.string(), projection: holderStateSchema });
export type HolderCheck = z.infer<typeof holderCheckSchema>;
const fingerprint = (state: OldCoinState) => JSON.stringify(state.bigHolders ?? null);

/** Network phase: caller must NOT hold the old-coin alarm lock. No raw blocks are fetched. */
export async function prepareHolderCheck(o: { book: BigHolderBook; state: OldCoinState; sources: OldCoinSources; now: number; signal: AbortSignal }): Promise<HolderCheck | null> {
  if (!o.book.addresses.length) return null;
  const parsed = holderStateSchema.safeParse(o.state.bigHolders), old = parsed.success ? parsed.data : undefined;
  if (old && !o.state.holderError && old.height >= (o.state.lastHeight ?? 0) && old.bookAt === o.book.refreshedAt && o.now - Date.parse(old.checkedAt) < 7 * 86_400_000) return null;
  if (!o.sources.unspent) throw new Error("Wallet unspent-output source unavailable; retained prior projection.");
  const height = await o.sources.tip(o.signal), hash = await o.sources.hash(height, o.signal);
  const projection = await initializeHolderState(o.book, height, hash, o.now, address => o.sources.unspent!(address, o.signal), old);
  if (await o.sources.tip(o.signal) !== height || await o.sources.hash(height, o.signal) !== hash)
    throw new Error("Wallet bootstrap tip changed; retained prior projection.");
  return { before: fingerprint(o.state), projection };
}

/** Short local phase under the alarm lock; never overwrite a scan that advanced while fetching. */
export function mergeHolderCheck(current: OldCoinState, book: BigHolderBook, incoming: HolderCheck): OldCoinState {
  const check = holderCheckSchema.parse(incoming), p = check.projection;
  if (fingerprint(current) !== check.before || p.bookAt !== book.refreshedAt || (current.lastHeight ?? -1) > p.height
    || current.recentHashes.some(h => h.height === p.height && h.hash !== p.hash))
    throw new Error("Wallet scan or book advanced during re-check; retry without replacing current state.");
  const next = { ...current, bigHolders: p }; delete next.holderError;
  return next;
}
