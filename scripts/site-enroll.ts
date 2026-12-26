#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readSiteConfig, SiteAuth } from "../src/web/site-auth";

/** Injectable delivery keeps enrollment tests entirely off the real Telegram chat. */
export async function siteEnroll(args: string[], dataDir: string, deliver: (link: string) => Promise<void>, print = (link: string) => console.log(link)) {
  if (args.length > 1 || args.some(a => !["--print", "--revoke"].includes(a))) throw new Error("Usage: bun scripts/site-enroll.ts [--print | --revoke]");
  if (process.env.DESK_DEMO === "1") throw new Error("Enrollment is disabled in demo mode.");
  const site = readSiteConfig(dataDir);
  if (!site) throw new Error("Configure private/site.json before enrollment.");
  const auth = new SiteAuth(dataDir, site);
  try {
    if (args[0] === "--revoke") { auth.revokeAll(); return "All passkeys, sessions and invitations revoked."; }
    const link = auth.enrollmentLink();
    try { if (args[0] === "--print") print(link); else await deliver(link); }
    catch { auth.cancelEnrollment(link); throw new Error("Enrollment delivery failed; the invitation was cancelled. Try again."); }
    return args[0] === "--print" ? null : "Passkey invitation sent to the configured Telegram chat. It expires in 15 minutes.";
  } finally { auth.close(); }
}

if (import.meta.main) {
  try {
    const dataDir = resolve((process.env.DESK_DATA_DIR ?? join(homedir(), ".oml-desk")).replace(/^~(?=\/|$)/, homedir()));
    const message = await siteEnroll(process.argv.slice(2), dataDir, async link => {
      // Use the sender's private credential precedence and chat selection, but do not
      // copy this bearer invitation into the ordinary research conversation history.
      const { telegramApi, telegramSettings } = await import("../src/telegram");
      const settings = telegramSettings();
      const result = await telegramApi(settings.token)("sendMessage", { chat_id: settings.chatId,
        text: "Set up your Portfolio Desk passkey. This one-time invitation expires in 15 minutes.",
        reply_markup: { inline_keyboard: [[{ text: "Set up passkey", url: link }]] } });
      if (!result.ok) throw new Error("Delivery failed.");
    });
    if (message) console.log(message);
  } catch {
    // Never expose parser input, Telegram errors or an invitation on the failure path.
    console.error("Site enrollment failed. Check private site settings, existing enrollment and Telegram delivery.");
    process.exitCode = 1;
  }
}
