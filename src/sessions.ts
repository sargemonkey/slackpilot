import {
  CopilotSession,
  createCopilotSession,
  destroySession,
} from "./acp.js";
import { config } from "./config.js";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

interface SessionEntry {
  session: CopilotSession;
  lastActivity: number;
}

// Map from Slack thread key to session entry with activity tracking
const sessions = new Map<string, SessionEntry>();

// In-flight creation promises to prevent duplicate session spawns (#1)
const pending = new Map<string, Promise<CopilotSession>>();

// Periodic sweep for idle sessions
const idleSweepInterval = setInterval(() => {
  const now = Date.now();
  const ttl = config.sessionIdleTtlMs;
  for (const [key, entry] of sessions) {
    if (now - entry.lastActivity > ttl) {
      destroySession(entry.session);
      sessions.delete(key);
      console.log(`[sessions] Expired idle session ${key} (inactive for ${Math.round((now - entry.lastActivity) / 60_000)}min)`);
    }
  }
}, 60_000);
// Allow the process to exit without waiting for this timer
idleSweepInterval.unref();

function getSessionKey(channelId: string, threadTs?: string): string {
  return threadTs ? `${channelId}:${threadTs}` : channelId;
}

/**
 * Get or create a Copilot session for a Slack conversation.
 * Each thread gets its own Copilot session for context isolation.
 * Uses an in-flight promise map to prevent race conditions.
 */
export async function getOrCreateSession(
  channelId: string,
  threadTs: string | undefined,
  onPermissionRequest: (
    params: RequestPermissionRequest
  ) => Promise<RequestPermissionResponse>
): Promise<CopilotSession> {
  const key = getSessionKey(channelId, threadTs);

  const entry = sessions.get(key);
  if (entry) {
    // Update activity and move to end for LRU eviction (#11)
    entry.lastActivity = Date.now();
    sessions.delete(key);
    sessions.set(key, entry);
    return entry.session;
  }

  // If creation is already in-flight for this key, wait for it (#1)
  const inflight = pending.get(key);
  if (inflight) return inflight;

  // Enforce max sessions with LRU eviction (#11)
  if (sessions.size >= config.maxSessions) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey) {
      const oldEntry = sessions.get(oldestKey)!;
      destroySession(oldEntry.session);
      sessions.delete(oldestKey);
      console.log(`[sessions] Evicted LRU session ${oldestKey} (max reached)`);
    }
  }

  console.log(`[sessions] Creating new Copilot session for ${key}`);
  const promise = createCopilotSession(onPermissionRequest).then((session) => {
    sessions.set(key, { session, lastActivity: Date.now() });
    pending.delete(key);
    return session;
  }).catch((err) => {
    pending.delete(key);
    throw err;
  });
  pending.set(key, promise);
  return promise;
}

/**
 * Remove and destroy a specific session.
 */
export function removeSession(
  channelId: string,
  threadTs?: string
): void {
  const key = getSessionKey(channelId, threadTs);
  const entry = sessions.get(key);
  if (entry) {
    destroySession(entry.session);
    sessions.delete(key);
    console.log(`[sessions] Destroyed session ${key}`);
  }
}

/**
 * Destroy all active sessions (for graceful shutdown).
 */
export function destroyAllSessions(): void {
  for (const [key, entry] of sessions) {
    destroySession(entry.session);
    console.log(`[sessions] Destroyed session ${key}`);
  }
  sessions.clear();
  clearInterval(idleSweepInterval);
}

/**
 * Get count of active sessions.
 */
export function getSessionCount(): number {
  return sessions.size;
}
