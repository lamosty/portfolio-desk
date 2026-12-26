import { afterEach, beforeEach } from "bun:test";
import { config } from "../../src/config";

export function useTimeZone(timeZone: string) {
  let previous: string | undefined;
  beforeEach(() => { previous = config().timeZone; config().timeZone = timeZone; });
  afterEach(() => { config().timeZone = previous; });
}
