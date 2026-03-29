import type { SayFn } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { getOrCreateSession, removeSession, getSessionCount } from "./sessions.js";
import { sendPrompt } from "./acp.js";
import { config } from "./config.js";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

const STREAM_UPDATE_INTERVAL_MS = 1500; // Slack rate limit safe (~1 req/sec)
const MAX_SLACK_MSG_LEN = 3900;

interface SlackMessageContext {
  channelId: string;
  threadTs: string;
  userText: string;
  say: SayFn;
  client: WebClient;
  userId: string;
}

// Pending interactive permission requests, keyed by "channelId:threadTs"
interface PendingPermission {
  resolve: (response: RequestPermissionResponse) => void;
  options: Array<{ optionId: string; name: string; kind: string }>;
}
const pendingPermissions = new Map<string, PendingPermission>();

/**
 * Check if a message is a reply to a pending permission prompt.
 * Returns true if handled as a permission response.
 */
export function tryHandlePermissionReply(
  channelId: string,
  threadTs: string,
  userText: string
): boolean {
  const key = `${channelId}:${threadTs}`;
  const pending = pendingPermissions.get(key);
  if (!pending) return false;

  const text = userText.toLowerCase().trim();

  // Match "yes", "allow", "approve", or option number/name
  const allowPatterns = ["yes", "y", "allow", "approve", "ok", "👍"];
  const denyPatterns = ["no", "n", "deny", "reject", "cancel", "👎"];

  if (allowPatterns.includes(text)) {
    // Select the first "allow" option
    const allowOption = pending.options.find(o =>
      o.kind === "allow_once" || o.kind === "allow_always"
    );
    if (allowOption) {
      pending.resolve({ outcome: { outcome: "selected", optionId: allowOption.optionId } });
    } else {
      pending.resolve({ outcome: { outcome: "cancelled" } });
    }
    pendingPermissions.delete(key);
    return true;
  }

  if (denyPatterns.includes(text)) {
    pending.resolve({ outcome: { outcome: "cancelled" } });
    pendingPermissions.delete(key);
    return true;
  }

  // Check if user typed an option number (e.g., "1", "2")
  const optionIndex = parseInt(text, 10) - 1;
  if (!Number.isNaN(optionIndex) && optionIndex >= 0 && optionIndex < pending.options.length) {
    const chosen = pending.options[optionIndex];
    pending.resolve({ outcome: { outcome: "selected", optionId: chosen.optionId } });
    pendingPermissions.delete(key);
    return true;
  }

  return false; // Not a recognized permission reply
}

// Slash-style commands handled directly by the bridge
const COMMANDS: Record<string, string> = {
  "/slackpilot-help":
    "📋 *SlackPilot Commands*\n" +
    "• `/slackpilot-help` — Show this help\n" +
    "• `/slackpilot-reset` — End current Copilot session for this thread\n" +
    "• `/slackpilot-status` — Show session info\n" +
    "• Everything else is sent to Copilot as a prompt",
};

function truncate(text: string): string {
  if (text.length > MAX_SLACK_MSG_LEN) {
    return text.slice(0, MAX_SLACK_MSG_LEN) + "\n\n_(truncated)_";
  }
  return text;
}

export async function handleSlackMessage(ctx: SlackMessageContext): Promise<void> {
  const { channelId, threadTs, userText, say, client, userId } = ctx;

  // Check if this message is a reply to a pending permission prompt
  if (tryHandlePermissionReply(channelId, threadTs, userText)) return;

  // Handle built-in commands
  if (userText === "/slackpilot-help") {
    await say({ text: COMMANDS["/slackpilot-help"], thread_ts: threadTs });
    return;
  }

  if (userText === "/slackpilot-reset") {
    removeSession(channelId, threadTs);
    await say({
      text: "🔄 Copilot session ended. Next message starts a fresh session.",
      thread_ts: threadTs,
    });
    return;
  }

  if (userText === "/slackpilot-status") {
    await say({
      text: `📊 Active sessions: ${getSessionCount()}/${config.maxSessions}`,
      thread_ts: threadTs,
    });
    return;
  }

  // Post initial "thinking" message that we'll update with streaming content
  const thinkingResult = await say({
    text: "🤔 _Thinking..._",
    thread_ts: threadTs,
  });

  // Extract the message ts so we can update it
  const messageTs =
    thinkingResult && typeof thinkingResult === "object" && "ts" in thinkingResult
      ? (thinkingResult as { ts: string }).ts
      : undefined;

  // Streaming state — declared before try so finally can access it (#3)
  let updateTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const onPermissionRequest = async (
      params: RequestPermissionRequest
    ): Promise<RequestPermissionResponse> => {
      // Auto-approve: select first allow option
      if (config.permissionPolicy === "auto-approve" && params.options.length > 0) {
        return { outcome: { outcome: "selected", optionId: params.options[0].optionId } };
      }

      // Deny: cancel all requests
      if (config.permissionPolicy === "deny") {
        return { outcome: { outcome: "cancelled" } };
      }

      // Ask: post to Slack and wait for user reply
      if (config.permissionPolicy === "ask" && params.options.length > 0) {
        const toolTitle = params.toolCall?.title ?? "a tool";
        const optionLines = params.options
          .map((opt, i) => `  *${i + 1}.* ${opt.name} _(${opt.kind})_`)
          .join("\n");

        await say({
          text:
            `🔐 *Permission Request*\n` +
            `Copilot wants to use: *${toolTitle}*\n\n` +
            `Options:\n${optionLines}\n\n` +
            `Reply *yes* to allow, *no* to deny, or type an option number.`,
          thread_ts: threadTs,
        });

        const permKey = `${channelId}:${threadTs}`;
        return new Promise<RequestPermissionResponse>((resolve) => {
          pendingPermissions.set(permKey, {
            resolve,
            options: params.options.map(o => ({
              optionId: o.optionId,
              name: o.name,
              kind: o.kind,
            })),
          });

          // Timeout — deny if no reply within configured timeout
          setTimeout(() => {
            if (pendingPermissions.has(permKey)) {
              pendingPermissions.delete(permKey);
              resolve({ outcome: { outcome: "cancelled" } });
              say({
                text: "⏰ Permission request timed out — denied automatically.",
                thread_ts: threadTs,
              }).catch(() => {});
            }
          }, config.permissionTimeoutMs);
        });
      }

      return { outcome: { outcome: "cancelled" } };
    };

    const session = await getOrCreateSession(
      channelId,
      threadTs,
      onPermissionRequest
    );

    // Streaming state
    let accumulated = "";
    let lastUpdatedLen = 0;
    let done = false;
    let thinkingTick = 0;
    const thinkingFrames = [
      "🤔 _Thinking..._",
      "🧠 _Warming up the neurons..._",
      "⚙️ _Processing your request..._",
      "🔍 _Analyzing..._",
      "💭 _Pondering..._",
      "🚀 _Almost there..._",
      "📝 _Drafting a response..._",
      "🔧 _Working on it..._",
      "✨ _Generating something good..._",
      "🤖 _Crunching the bits..._",
      "🎯 _Zeroing in..._",
      "📡 _Consulting the AI oracle..._",
    ];

    const flushUpdate = async () => {
      if (!messageTs) return;

      // No content yet — animate the thinking indicator
      if (accumulated.length === 0) {
        const frame = thinkingFrames[thinkingTick % thinkingFrames.length];
        thinkingTick++;
        try {
          await client.chat.update({
            channel: channelId,
            ts: messageTs,
            text: frame,
          });
        } catch { /* ignore rate limits */ }
        return;
      }

      // Content arrived but hasn't changed since last flush
      if (accumulated.length === lastUpdatedLen) return;

      lastUpdatedLen = accumulated.length;
      const displayText = truncate(accumulated) + (done ? "" : "\n\n⏳ _streaming..._");
      try {
        await client.chat.update({
          channel: channelId,
          ts: messageTs,
          text: displayText,
        });
      } catch {
        // Ignore update failures (e.g., rate limiting)
      }
    };

    // Start periodic updates
    if (messageTs) {
      updateTimer = setInterval(flushUpdate, STREAM_UPDATE_INTERVAL_MS);
    }

    const onChunk = (chunk: string) => {
      accumulated += chunk;
    };

    const response = await sendPrompt(session, userText, onChunk);
    done = true;

    // Final update with complete response
    const finalText = truncate(response || "(Copilot returned an empty response)");

    if (messageTs) {
      await client.chat.update({
        channel: channelId,
        ts: messageTs,
        text: finalText,
      });
    } else {
      await say({ text: finalText, thread_ts: threadTs });
    }
  } catch (err) {
    console.error(`[bridge] Error handling message:`, err);

    // Send generic error to Slack — don't leak system details (#6)
    const userMessage = "❌ Something went wrong processing your request. Check server logs for details.";
    if (messageTs) {
      await client.chat.update({
        channel: channelId,
        ts: messageTs,
        text: userMessage,
      }).catch(() => {});
    } else {
      await say({ text: userMessage, thread_ts: threadTs });
    }

    // Only destroy session on fatal errors, not transient ones (#15)
    const isFatal = err instanceof Error &&
      (err.message.includes("timed out") ||
       err.message.includes("EPIPE") ||
       err.message.includes("killed") ||
       err.message.includes("Invalid session") ||
       err.message.includes("Failed to start"));
    if (isFatal) {
      removeSession(channelId, threadTs);
    }
  } finally {
    // Always clear the interval timer, even on error (#3)
    if (updateTimer) clearInterval(updateTimer);
  }
}
