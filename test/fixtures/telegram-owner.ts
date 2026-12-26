import { beforeEach, afterEach } from "bun:test";

export function useTelegramOwner(chatId = "7") {
  let previous: string | undefined;
  beforeEach(() => { previous = process.env.DESK_TELEGRAM_CHAT_ID; process.env.DESK_TELEGRAM_CHAT_ID = chatId; });
  afterEach(() => { if (previous === undefined) delete process.env.DESK_TELEGRAM_CHAT_ID; else process.env.DESK_TELEGRAM_CHAT_ID = previous; });
}
