import type { PolitePolicy } from "./polite-http";

/** Explicit clock and private pacing store injection for mocked providers. */
export type XHttpPolicy = Pick<PolitePolicy, "stateDir" | "now" | "sleep">;
