import { plugin } from "bun";

// Stop at the first source read, before any network request or holdings read.
globalThis.fetch = (async () => { throw new Error("This fixture forbids network requests."); }) as unknown as typeof fetch;
plugin({
  name: "band-lock-status-fixture",
  setup(build) {
    build.onLoad({ filter: /\/src\/data\/btc-daily\.ts$/ }, () => ({ loader: "ts", contents: `
      export const BTC_DAILY_SOURCE = "https://example.org/fictional-closes";
      export function refreshBtcDaily() { throw new Error("Bitcoin daily closes: the required UTC close is unavailable."); }
      export function savedBtcDaily() { throw new Error("Fixture has no saved closes."); }
    ` }));
  },
});
