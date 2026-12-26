import { allSymbols } from "./bars";
import { flexPositions } from "./flex";
import { lastAccountReading, readingNewerThanStatement } from "./account-readings";
import { loadThemes } from "../calc/themes";
import { readWatchlist } from "./watchlist";

/** The same stored `all` membership as quality_screen, plus current configured
 * themes/Favorites and the newer saved book. No broker connection or refresh. */
export function wholeFieldUniverse() {
  let stored: string[] = [];
  try { stored = allSymbols(); } catch { /* Theme/Favorite/held membership survives an empty price store. */ }
  const themes = loadThemes(), favorites = readWatchlist();
  const statement = flexPositions(), saved = lastAccountReading(statement?.account);
  const live = saved && readingNewerThanStatement(saved, statement?.asOf) ? saved : undefined;
  const positions = live ? live.positions.map(p => ({ symbol: p.symbol, assetClass: p.secType, quantity: p.quantity, option: p.option })) : statement?.positions ?? [];
  const held = new Set(positions.filter(p => p.quantity !== 0).map(p => (p.option?.underlying ?? p.symbol).toUpperCase()));
  // Unrouted foreign Favorites remain visible under their saved source symbol.
  // They cannot borrow a colliding US ticker's company facts or closing price.
  const favoriteSymbols = new Set(favorites?.entries.map(e => (e.symbol ?? e.sourceSymbol).toUpperCase()) ?? []);
  const unrouted = new Set(favorites?.entries.filter(e => e.status !== "supported").map(e => e.sourceSymbol.toUpperCase()) ?? []);
  const memberships = new Map<string, string[]>();
  for (const [theme, members] of Object.entries(themes.universes)) for (const symbol of members) memberships.set(symbol.toUpperCase(), [...(memberships.get(symbol.toUpperCase()) ?? []), theme]);
  const symbols = [...new Set([...stored, ...memberships.keys(), ...favoriteSymbols, ...held])].sort();
  return { symbols, storedMembers: stored.length, heldSource: live ? "saved_live" : statement ? "saved_statement" : "unavailable", heldAsOf: live?.fetchedAt ?? statement?.asOf ?? null,
    members: symbols.map(symbol => ({ symbol, held: held.has(symbol), favorite: favoriteSymbols.has(symbol), themes: memberships.get(symbol) ?? [], identityUnresolved: unrouted.has(symbol) && !stored.includes(symbol) && !memberships.has(symbol) && !held.has(symbol) })) };
}
