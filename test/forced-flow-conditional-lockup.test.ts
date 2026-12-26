import { expect, test } from "bun:test";
import { eventLine, lockupEvents, parseLockupTable } from "../src/calc/forced-flow";

const release = "June 1, 2027 (90th day after the date of this prospectus)";
const source = "https://example.test/prospectus";
for (const condition of ["if", "If", "IF", "iF"]) test(`a ${condition} condition stays conditional in the lock-up event`, () => {
  const text = `Shares will be available for sale in the public market as follows: ${release}, ${condition} the closing price exceeds the offering price for five trading days. Up to 50 million shares`;
  const rows = parseLockupTable(text);
  expect(rows).toMatchObject([{ date: "2027-06-01", conditional: true, sharesMillions: 50 }]);
  const event = lockupEvents("SYN", "Synthetic Company", rows, source)[0]!;
  expect(event.who).toContain("if the prospectus condition is met");
  expect(eventLine(event, "2027-05-28")).toContain("if the prospectus condition is met");
});
test("conditional and unconditional holders on one date stay separate", () => {
  const text = `Shares will be available for sale in the public market as follows: ${release}. Up to 20 million shares. ${release}, if the closing price exceeds the offering price. Up to 50 million shares. ${release}. Up to 10 million shares.`;
  const events = lockupEvents("SYN", "Synthetic Company", parseLockupTable(text), source);
  expect(events).toHaveLength(2);
  expect(new Set(events.map(e => e.id)).size).toBe(2);
  expect(events.find(e => e.id.endsWith(":if"))).toMatchObject({ sharesMillions: 50 });
  expect(events.find(e => !e.id.endsWith(":if"))).toMatchObject({ sharesMillions: 30 });
  expect(events.find(e => !e.id.endsWith(":if"))!.who).not.toContain("if the prospectus");
});
