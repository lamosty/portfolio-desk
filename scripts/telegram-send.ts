#!/usr/bin/env bun
import { sendTelegram, telegramApi, telegramSettings } from "../src/telegram";

if (import.meta.main) {
  try {
    const settings = telegramSettings();
    const args = process.argv.slice(2), detailed = args[0] === "--receipt-json";
    if (detailed) args.shift();
    let ideaIds: string[] | undefined;
    if (args[0] === "--idea-ids") { args.shift(); ideaIds = JSON.parse(args.shift() ?? "null"); }
    if (args.length % 2) throw new Error("Link buttons need label and HTTPS address pairs.");
    const buttons = [];
    for (let i = 0; i < args.length; i += 2) buttons.push({ text: args[i]!, url: args[i + 1]! });
    let replyLink = false;
    const status = await sendTelegram(telegramApi(settings.token), settings.chatId, settings.dataDir, await Bun.stdin.text(), buttons, Date.now, receipt => { replyLink = receipt.replyLink; }, { ideaIds });
    console.log(detailed ? JSON.stringify({ status: Math.abs(status), replyLink }) : Math.abs(status));
    if (status < 0) process.exitCode = 1;
  } catch {
    // The sender's contract is status only; 0 means no HTTP response was available.
    console.log(0);
    process.exitCode = 1;
  }
}
