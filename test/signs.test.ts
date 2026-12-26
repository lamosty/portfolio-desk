import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DESK_VIEW_FILE, writeDeskView, type DeskView } from "../src/desk-view";
import { signsCovering, warningSigns } from "../src/signs";

const sign: DeskView["signs"][number] = {
  id: "ficx-supply", name: "Fictional supply squeeze", on: true, since: "2031-03-02",
  summary: "A fictional supplier cut its output by half",
  symbols: ["FICX", "FICY"], tripped: "A fictional supplier cut its output by half",
  source: "https://example.com/fic/supply", clears: "The supplier restores output.",
  updatedAt: "2031-03-02",
};
const off: DeskView["signs"][number] = { ...sign, id: "ficz-old", symbols: ["FICZ"], on: false, updatedAt: "2031-03-04" };

function withView(signs: DeskView["signs"], run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "signs-"));
  try {
    writeDeskView(root, { version: 1, updatedAt: "2031-03-02T12:00:00Z", view: { asOf: "2031-03-02", risk: "Hold", fact: "Calm", nextEuro: "Index" }, holdings: [], signs, outside: [] });
    run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("warningSigns lists only signs that are on, each with one ready line and its source", () => {
  withView([sign, off], root => {
    const result = warningSigns(root);
    expect(result.errors).toBeUndefined();
    expect(typeof result.note).toBe("string");
    expect(result.on).toHaveLength(1);
    const [row] = result.on;
    expect(row).toMatchObject({ id: sign.id, name: sign.name, since: sign.since, symbols: sign.symbols, chapters: [DESK_VIEW_FILE] });
    for (const part of [sign.name!, sign.since!, sign.tripped!, "The supplier restores output", sign.source!]) expect(row!.line).toContain(part);
  });
});

test("the quiet case is an empty list with no signs, and a missing desk-view.json fails closed", () => {
  withView([], root => {
    expect(warningSigns(root)).toEqual({ on: [] });
    const absent = warningSigns(join(root, "absent"));
    expect(absent.on).toEqual([]);
    expect(absent.errors).toHaveLength(1);
    expect(absent.errors![0]!.path).toBe(DESK_VIEW_FILE);
    expect(signsCovering("FICX", root)).toBeUndefined();
    expect(signsCovering("FICX", join(root, "absent"))?.note).toBe("The Book's signs could not be read in full; read them in the Book before relying on this result.");
  });
});

test("a corrupt desk-view.json surfaces an error on warningSigns and signsCovering", () => {
  const root = mkdtempSync(join(tmpdir(), "signs-corrupt-"));
  try {
    writeFileSync(join(root, DESK_VIEW_FILE), "{corrupt", "utf8");
    const result = warningSigns(root);
    expect(result.on).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0]!.path).toBe(DESK_VIEW_FILE);
    const covering = signsCovering("FICQ", root);
    expect(covering?.on).toEqual([]);
    expect(covering?.errors).toHaveLength(1);
    expect(covering?.note).toBeTruthy();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("signsCovering matches the symbol exactly, ignores signs that are off and does not look through", () => {
  withView([sign, off], root => {
    expect(signsCovering("ficx", root)?.on.map(s => s.id)).toEqual([sign.id]);
    expect(signsCovering("FICZ", root)).toBeUndefined();
    expect(signsCovering("FICXX", root)).toBeUndefined();
  });
});
