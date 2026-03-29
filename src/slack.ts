import { App, LogLevel } from "@slack/bolt";
import { config } from "./config.js";
import { handleSlackMessage } from "./bridge.js";

// Event deduplication — Slack Socket Mode can deliver events twice
const processedEvents = new Set<string>();
const EVENT_DEDUP_TTL_MS = 60_000;

function isDuplicate(eventTs: string): boolean {
  if (processedEvents.has(eventTs)) return true;
  processedEvents.add(eventTs);
  setTimeout(() => processedEvents.delete(eventTs), EVENT_DEDUP_TTL_MS);
  return false;
}

export function createSlackApp(): App {
  const app = new App({
    token: config.slack.botToken,
    appToken: config.slack.appToken,
    socketMode: true,
    logLevel: LogLevel.INFO,
  });

  // Handle DMs
  app.message(async ({ message, say, client }) => {
    // Only handle user messages with non-empty text (#17)
    if (message.subtype || !("text" in message) || !message.text?.trim()) return;
    if (isDuplicate(message.ts as string)) return;

    const threadTs = ("thread_ts" in message && message.thread_ts) ? message.thread_ts : message.ts as string;
    const channelId = message.channel;
    const userText = message.text;

    await handleSlackMessage({
      channelId,
      threadTs,
      userText,
      say,
      client,
      userId: "user" in message ? message.user ?? "unknown" : "unknown",
    });
  });

  // Handle @mentions in channels
  app.event("app_mention", async ({ event, say, client }) => {
    const threadTs = event.thread_ts ?? event.ts;
    const channelId = event.channel;
    // Strip the bot mention from the text
    const userText = event.text.replace(/<@[A-Z0-9]+>/g, "").trim();

    if (isDuplicate(event.ts)) return;

    if (!userText) {
      await say({
        text: "👋 Send me a message and I'll pass it to Copilot!",
        thread_ts: threadTs,
      });
      return;
    }

    await handleSlackMessage({
      channelId,
      threadTs,
      userText,
      say,
      client,
      userId: event.user ?? "unknown",
    });
  });

  return app;
}
