import { afterEach, beforeEach } from "bun:test";
import { config } from "../../src/config";

// config() can already be cached by another test file before scoring fixtures load.
export function useScoringConfig() {
  let previous: string;
  beforeEach(() => { previous = config().benchmark; config().benchmark = "SPY"; });
  afterEach(() => { config().benchmark = previous; });
}
