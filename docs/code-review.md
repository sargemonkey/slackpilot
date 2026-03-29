# SlackPilot Code Review

**Date:** 2026-03-28  
**Scope:** All source files in `src/`, project configuration  
**Dimensions:** Security, error handling, concurrency, memory, architecture, type safety, edge cases, performance, code quality

---

## Summary

| Severity | Count | Key Themes |
|----------|-------|------------|
| **Critical** | 3 | Race conditions in session creation & prompt handling; interval timer leak |
| **High** | 4 | No process error handling; missing credential validation; info disclosure; no .gitignore |
| **Medium** | 8 | Type safety (`any`, unsafe casts, `NaN`); FIFO-not-LRU eviction; unclean shutdown; phantom timers; aggressive session teardown |
| **Low** | 4 | Unnecessary dynamic import; whitespace messages; type assertion gap; Windows dev script |

---

## Critical

### 1. Race condition: duplicate sessions leak child processes

**File:** `src/sessions.ts` (lines 28–48)  
**Category:** Concurrency

`getOrCreateSession` is async with no mutual exclusion. The check-then-create pattern (`sessions.get()` → `await createCopilotSession()` → `sessions.set()`) is a classic TOCTOU race. When two Slack messages arrive for the same thread within milliseconds, both spawn a Copilot CLI process. The second `sessions.set()` silently overwrites the first — **the first child process is leaked forever** with no reference and no cleanup.

**Fix:** Use a per-key in-flight promise map:

```typescript
const pending = new Map<string, Promise<CopilotSession>>();

export async function getOrCreateSession(...) {
  const key = getSessionKey(channelId, threadTs);
  const existing = sessions.get(key);
  if (existing) return existing;

  const inflight = pending.get(key);
  if (inflight) return inflight;

  const promise = createCopilotSession(onPermissionRequest).then(session => {
    sessions.set(key, session);
    pending.delete(key);
    return session;
  });
  pending.set(key, promise);
  return promise;
}
```

---

### 2. Race condition: concurrent prompts corrupt responses

**File:** `src/acp.ts` (lines 48, 106–131)  
**Category:** Concurrency

`responseCollector` is a single closure variable shared across all prompts on a session. If two `sendPrompt` calls overlap (possible due to issue #1 or rapid messages), the second overwrites the first's collector. Chunks from the first prompt go to the second's `fullResponse`.

**Fix:** Serialize prompts with a per-session mutex, or guard against concurrent calls:

```typescript
let promptInFlight = false;

export async function sendPrompt(session, text, onChunk?) {
  if (promptInFlight) throw new Error("Session busy");
  promptInFlight = true;
  try { /* existing logic */ }
  finally { promptInFlight = false; setCollector(null); }
}
```

---

### 3. Interval timer leak on error path

**File:** `src/bridge.ts` (lines 114–126 vs 140–155)  
**Category:** Memory / Resource Leak

`setInterval(flushUpdate, 1500)` is started at line 115 but only cleared on the happy path (line 126). If `sendPrompt` throws, the catch block **never clears the interval**. It runs indefinitely, calling `flushUpdate` every 1.5s for a dead conversation, holding closure references and making Slack API calls.

**Fix:** Clear in a `finally` block:

```typescript
try {
  // ... existing code ...
} catch (err) {
  // ... error handling ...
} finally {
  if (updateTimer) clearInterval(updateTimer);
}
```

---

## High

### 4. No child process error/exit handling

**File:** `src/acp.ts` (lines 21–33)  
**Category:** Error Handling

The spawned `copilotProcess` has no `error` or `exit` listeners. If the CLI binary doesn't exist, crashes, or is OOM-killed, `sendPrompt` hangs silently for 5 minutes until the timeout fires. The dead session remains in the map, so all subsequent messages to that thread also hang.

**Fix:** Add event listeners and reject pending prompts on unexpected exit.

---

### 5. Missing credential validation — cryptic failures

**File:** `src/config.ts` (lines 39–40)  
**Category:** Security / UX

`process.env.SLACK_BOT_TOKEN!` uses a non-null assertion. If tokens are missing, the Slack SDK gets `undefined` and fails with an opaque internal error.

**Fix:**

```typescript
if (!config.slack.botToken || !config.slack.appToken) {
  console.error("❌ Missing SLACK_BOT_TOKEN or SLACK_APP_TOKEN");
  process.exit(1);
}
```

---

### 6. Error messages leak system info to Slack

**File:** `src/bridge.ts` (lines 141–149)  
**Category:** Security

`err.message` from process failures, ACP errors, or Node.js system errors is sent directly to Slack. These can contain file paths, env var names, hostnames, or stack traces.

**Fix:** Send a generic message to Slack; log details server-side only.

---

### 7. No `.gitignore` — credentials at risk

**File:** Project root  
**Category:** Security

No `.gitignore` exists. `.env`, `config.json` (with real tokens), `node_modules/`, and `dist/` could all be committed to version control.

**Fix:** Create `.gitignore` with `node_modules/`, `dist/`, `.env`, `config.json`.

---

## Medium

### 8. `any` monkey-patching for `_setCollector`

**File:** `src/acp.ts` (lines 90–92, 109–111)  
**Category:** Type Safety

`(session as any)._setCollector` attaches a private function via unsafe cast. If anyone constructs a `CopilotSession` without `createCopilotSession`, `sendPrompt` throws `TypeError: setCollector is not a function`.

**Fix:** Use a `WeakMap<CopilotSession, ...>` instead of monkey-patching.

---

### 9. Unsafe `permissionPolicy` cast

**File:** `src/config.ts` (line 47)  
**Category:** Type Safety

Any string is cast to the union type. If a user sets `PERMISSION_POLICY=ask`, the value silently becomes invalid — permissions are denied with no feedback.

**Fix:** Validate the value at startup and fail with a clear message.

---

### 10. `parseInt` can produce `NaN` — disables session limit

**File:** `src/config.ts` (line 49)  
**Category:** Input Validation

`parseInt("five", 10)` returns `NaN`. `sessions.size >= NaN` is always `false`, silently disabling the session limit and allowing unlimited child processes.

**Fix:** `Number.isNaN(parsed) ? 5 : parsed`

---

### 11. Session eviction is FIFO, not LRU

**File:** `src/sessions.ts` (lines 36–42)  
**Category:** Architecture

Eviction uses `sessions.keys().next().value` — the first-inserted key. An actively-used session can be evicted while idle sessions survive.

**Fix:** On access, delete and re-insert the key to move it to the end of Map iteration order.

---

### 12. Slack app not stopped on shutdown

**File:** `src/index.ts` (lines 12–16)  
**Category:** Resource Cleanup

`shutdown()` never calls `app.stop()`. The Socket Mode WebSocket is abandoned without a clean close.

**Fix:** Call `await app.stop()` before `process.exit()`.

---

### 13. Timeout timer not cancelled on prompt success

**File:** `src/acp.ts` (lines 118–126)  
**Category:** Memory Leak

The 5-minute `setTimeout` in `Promise.race` is never cleared on success. Under load, hundreds of phantom timers accumulate, each holding closure references.

**Fix:** Store the timer ID and `clearTimeout` in a `finally` block.

---

### 14. No `unhandledRejection` handler

**File:** `src/index.ts`  
**Category:** Resilience

A single unhandled rejection in an async event handler terminates the entire process.

**Fix:** Add `process.on('unhandledRejection', ...)` with error logging.

---

### 15. Aggressive session destruction on any error

**File:** `src/bridge.ts` (line 154)  
**Category:** Resilience

The catch block calls `removeSession()` on *any* error, including transient Slack API rate limits or network hiccups. Users lose conversation context unnecessarily.

**Fix:** Only destroy on session-level failures (timeout, EPIPE, process exit), not transient errors.

---

## Low

### 16. Unnecessary dynamic import for `getSessionCount`

**File:** `src/bridge.ts` (line 57)  
**Category:** Code Quality

`await import("./sessions.js")` is used despite the module already being statically imported. Add `getSessionCount` to the existing static import.

---

### 17. Whitespace-only messages pass through to Copilot

**File:** `src/slack.ts` (line 16)  
**Category:** Edge Cases

A message of `"   "` is truthy and passes the `!message.text` check, creating a session for whitespace.

**Fix:** Add `.trim()` check.

---

### 18. `thread_ts` type assertion gap

**File:** `src/slack.ts` (line 18)  
**Category:** Type Safety

`message.thread_ts` can be `undefined` even when the property exists. The `as string` cast masks this.

**Fix:** `const threadTs = message.thread_ts || message.ts`

---

### 19. `dev` script uses `&` — broken on Windows

**File:** `package.json` (line 14)  
**Category:** DX

`"tsc --watch & node --watch dist/index.js"` uses Unix shell backgrounding. On Windows (the primary dev platform), this doesn't work.

**Fix:** Use `concurrently` or `npm-run-all`.

---

## Recommended Priority

1. **Fix the interval leak** (#3) — one-line `finally` block, highest ROI
2. **Add session creation lock** (#1) — prevents leaked child processes
3. **Add process error/exit handlers** (#4) — prevents 5-minute hangs
4. **Validate config at startup** (#5) — better first-run experience
5. **Create `.gitignore`** (#7) — prevents credential leaks
6. **Sanitize error messages** (#6) — prevents info disclosure
