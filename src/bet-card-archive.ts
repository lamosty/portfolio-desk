import { join } from "node:path";
import { ownedText } from "./idea-journal";
import type { BetCardChoice } from "./note-fields";

export type ArchivedBetCard = Record<string, unknown> & { status: "computed"; symbol: string; timestamp: string };

/** Shared by the note writer and site reader, without importing the note store
 * back into itself. A partial/corrupt archive cannot certify a unique reference. */
export function readBetCardArchive(dataDir: string) {
  const cards: ArchivedBetCard[] = [], warnings: string[] = [];
  try {
    const raw = ownedText(join(dataDir, "bet-cards.jsonl"));
    for (const line of raw.split("\n").filter(Boolean)) {
      try {
        const card = JSON.parse(line);
        if (!card || card.status !== "computed" || typeof card.symbol !== "string" || !/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/.test(card.symbol)
          || typeof card.timestamp !== "string" || !Number.isFinite(Date.parse(card.timestamp))) throw new Error();
        cards.push(card);
      } catch { warnings.push("Invalid archived bet card omitted."); }
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") warnings.push("Bet card archive unavailable."); }
  return { cards, warnings };
}

export function requireChoiceCard(choice: BetCardChoice, archive: ReturnType<typeof readBetCardArchive>) {
  if (archive.warnings.length) throw new Error("Bet card choice: archive incomplete or unreadable; unique card cannot be established.");
  const matches = archive.cards.filter(c => c.symbol === choice.symbol && Date.parse(c.timestamp) === Date.parse(choice.cardAt));
  if (!matches.length) throw new Error("Bet card choice: card not found.");
  if (matches.length !== 1) throw new Error("Bet card choice: ambiguous card reference.");
  return matches[0]!;
}
