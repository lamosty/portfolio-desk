import { expect, test } from "bun:test";

test("ago follows a relative age, never a date", async () => {
  // @ts-expect-error No-build browser formats.
  const { agoText } = await import("../web/js/util.js");
  const now = Date.parse("2026-12-09T12:00:00Z");
  expect(agoText("2026-12-09T11:53:00Z", now)).toBe("7m ago");
  expect(agoText("2026-12-07T11:00:00Z", now)).toBe("2d ago");
  expect(agoText("2026-12-09T11:59:30Z", now)).toBe("just now");
  expect(agoText("2026-11-17T12:00:00Z", now)).toBe("17 Nov");
  expect(agoText(undefined, now)).toBe("—");
});
