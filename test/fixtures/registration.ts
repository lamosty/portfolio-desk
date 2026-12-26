import { config } from "../../src/config";
import { runEventPoll, type EventPollOptions } from "../../src/event-watch";

// Exercise the registration search and filing checks with a synthetic SEC response.
export async function pollRegistration(options: EventPollOptions, company: string, beforeReply?: () => void) {
  const prior = globalThis.fetch, desk = config(), sec = desk.sec, agent = process.env.SEC_USER_AGENT;
  // The search sends only the public contact, so both settings must hold it.
  process.env.SEC_USER_AGENT = "oml-desk/0.1 research@example.test";
  desk.sec = { contact: "research@example.test" };
  globalThis.fetch = Object.assign(async () => {
    beforeReply?.();
    return Response.json({ hits: { hits: [{ _source: {
      form: "S-1", file_date: new Date(options.now).toISOString().slice(0, 10),
      display_names: [company], ciks: ["0000999999"], adsh: "0000999999-26-000001",
    } }] } });
  }, { preconnect() {} });
  try { return await runEventPoll(options); }
  finally {
    globalThis.fetch = prior; desk.sec = sec;
    if (agent === undefined) delete process.env.SEC_USER_AGENT; else process.env.SEC_USER_AGENT = agent;
  }
}
