import { expect, test } from "bun:test";
import { realpathSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgreementsCli } from "../scripts/agreements-write";
import { emptyAgreementsStore, readAgreements, readAgreementsHistory } from "../src/agreements";

test("first apply saves an owner agreement with revision and assent checks", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "first-agreement-")));
  const next = { ...emptyAgreementsStore(), labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Keep it" }] };
  const request = { expectedRevision: 0, actor: "Synthetic test", op: "add", id: "labels:FICX", next };
  const apply = (value: object) => runAgreementsCli(["apply", "--root", root], JSON.stringify(value));
  expect(() => apply(request)).toThrow("ownerWords");
  expect(() => apply({ ...request, expectedRevision: 1 })).toThrow();
  expect(apply({ ...request, ownerWords: "Keep it", source: "Synthetic conversation" })).toBe(0);
  expect(readAgreements(root)).toMatchObject({ ok: true, data: { revision: 1, labels: [{ symbol: "FICX", call: "Keep it" }] } });
  expect(readAgreementsHistory(root)).toMatchObject([{ revision: 1, op: "add", ownerWords: "Keep it" }]);
  expect(() => apply({ ...request, ownerWords: "Keep it", source: "Synthetic conversation" })).toThrow();
});
