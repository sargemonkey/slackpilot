# SlackPilot Resilience Review

**Date:** 2026-03-28  
**Scope:** All source files — ability to handle failures, recover, and maintain availability

---

## Executive Summary

SlackPilot has a clean architecture but significant resilience gaps for 24/7 operation. 21 findings across 10 resilience dimensions.

| Severity | Count | Key Themes |
|----------|-------|------------|
| 🔴 Critical | 3 | Dead process undetected, no init timeout, session creation race |
| 🟡 High | 8 | Spawn failure, no retries, silent eviction, concurrent prompt corruption, no concurrency limit, timeout doesn't cancel, no idle TTL, duplicate events |
| 🟠 Medium | 7 | Error destroys context, unbounded memory, Slack API timeouts, shutdown timing, no SIGKILL fallback, no structured logs, no health check |
| 🟢 Low | 3 | Silent error swallowing, interleaved stderr, maxSessions validation |

---

## 1. Failure Modes

### 1.1 — Child Process Death Goes Undetected (🔴 Critical)
**Scenario:** Copilot CLI crashes or is OOM-killed.  
**Current:** Session map retains stale entry. Next `sendPrompt()` writes to closed pipe → EPIPE or hangs forever.  
**Desired:** Detect exit immediately, clean up session, auto-create on next message.  
**Status:** ✅ Fixed — added `error`/`exit` event handlers in acp.ts

### 1.2 — No Timeout on Session Creation (🔴 Critical)
**Scenario:** `connection.initialize()` or `newSession()` never resolves.  
**Current:** `getOrCreateSession()` blocks indefinitely. User sees "Thinking..." forever.  
**Desired:** Session creation should timeout after ~30 seconds.  
**Recommendation:** Wrap init calls with `Promise.race` timeout.

### 1.3 — spawn() Failure Mode Incomplete (🟡 High)
**Scenario:** `copilot` binary not in PATH.  
**Current:** `spawn()` emits async `error` event with no handler.  
**Status:** ✅ Fixed — added `error` event handler in acp.ts

---

## 2. Recovery Mechanisms

### 2.1 — No Retry on Transient Failures (🟡 High)
**Scenario:** Session creation fails transiently.  
**Current:** Error propagates to user immediately. Must manually retry.  
**Recommendation:** Add 1-2 retries with backoff for session creation.

### 2.2 — Error Destroys All Context (🟠 Medium)
**Scenario:** Single prompt timeout but CLI process still alive.  
**Current:** `removeSession()` kills everything.  
**Status:** ✅ Fixed — only destroy on fatal errors (timeout, EPIPE, killed)

---

## 3. Graceful Degradation

### 3.1 — Silent Session Eviction (🟡 High)
**Scenario:** Max sessions reached, active conversation evicted.  
**Current:** Oldest session evicted with no notification.  
**Status:** ✅ Partially fixed — now uses LRU (re-insert on access) instead of FIFO

### 3.2 — No Busy Response for Concurrent Prompts (🟠 Medium)
**Scenario:** Two rapid messages in same thread.  
**Current:** Shared `responseCollector` gets overwritten → corrupted responses.  
**Status:** ✅ Fixed — added per-session `promptInFlight` guard

---

## 4. Backpressure

### 4.1 — No Concurrency Limit on Incoming Messages (🟡 High)
**Scenario:** Burst of 50 messages arrives simultaneously.  
**Current:** All processed concurrently, thrashing session creation/eviction.  
**Recommendation:** Add `activeRequests` counter with configurable max.

### 4.2 — Unbounded Response Accumulation (🟠 Medium)
**Scenario:** Copilot returns multi-megabyte output.  
**Current:** `fullResponse` grows unboundedly in memory.  
**Recommendation:** Cap accumulation at ~50KB.

---

## 5. Timeout Strategy

### 5.1 — Timeout Doesn't Cancel Underlying Operation (🟡 High)
**Scenario:** 5-minute timeout fires.  
**Current:** `Promise.race` rejects but `connection.prompt()` continues in background.  
**Recommendation:** Kill and recreate session after timeout.

### 5.2 — Slack API Calls Have No Explicit Timeouts (🟠 Medium)
**Scenario:** Slack API slow/unresponsive.  
**Current:** Uses SDK default ~30s timeouts.  
**Recommendation:** Document dependency or add explicit timeouts.

---

## 6. State Consistency

### 6.1 — Race Condition in getOrCreateSession (🔴 Critical)
**Scenario:** Two messages for same new thread arrive simultaneously.  
**Current:** Both create sessions, second overwrites first → orphaned process.  
**Status:** ✅ Fixed — added in-flight promise map (`pending`) for deduplication

### 6.2 — No Session Liveness Validation (🟡 High)
**Scenario:** Process exits between creation and next use.  
**Current:** Stale session returned.  
**Recommendation:** Check `process.exitCode` before returning session.

---

## 7. Restart Safety

### 7.1 — Shutdown Races Async Cleanup (🟡 High)
**Scenario:** SIGTERM received, `process.exit(0)` fires before children terminate.  
**Status:** ✅ Partially fixed — shutdown now calls `app.stop()`, but still doesn't wait for children.  
**Recommendation:** Add brief delay or await child exit before `process.exit`.

### 7.2 — No SIGKILL Fallback (🟠 Medium)
**Scenario:** Child process ignores SIGTERM.  
**Recommendation:** Send SIGTERM, wait 5s, then SIGKILL.

---

## 8. Monitoring & Observability

### 8.1 — No Structured Logging (🟠 Medium)
**Current:** `console.log` with emoji strings, no timestamps/correlation IDs.  
**Recommendation:** Add session key to all log lines at minimum.

### 8.2 — No Health Check (🟠 Medium)
**Current:** No external way to check if bot is functional.  
**Recommendation:** Expose HTTP health endpoint or periodic heartbeat.

### 8.3 — Silent Error Swallowing in Streaming (🟢 Low)
**Current:** All `chat.update` errors silently caught.  
**Recommendation:** Log non-rate-limit errors at warn level.

---

## 9. Resource Exhaustion

### 9.1 — No Session Idle Timeout (🟡 High)
**Current:** Sessions live forever until evicted, reset, or error.  
**Recommendation:** Add configurable TTL (e.g., 30 min) with periodic sweep.

### 9.2 — Interleaved stderr (🟢 Low)
**Current:** All child stderr goes to parent stderr, interleaved.  
**Recommendation:** Capture per-session stderr with session key prefix.

### 9.3 — maxSessions Not Range-Validated (🟢 Low)
**Current:** 0, -1, or 99999 all accepted.  
**Status:** ✅ Fixed — NaN now falls back to default 5.  
**Recommendation:** Also validate range (1-100).

---

## 10. Chaos Scenarios

### 10.1 — Copilot Hangs Forever (🟡 High)
**Current:** 5-min timeout fires but underlying operation continues.  
**Combined with 6.1:** New message during cleanup window may race.  
**Recommendation:** Timeout → kill process → remove session atomically.

### 10.2 — Slack Duplicate Events (🟡 High)
**Current:** Both events processed → two "Thinking..." messages and two responses.  
**Recommendation:** Deduplicate by message `ts` with 60s TTL set.

### 10.3 — Messages During Shutdown (🟠 Medium)
**Current:** Sessions destroyed mid-flight, user sees permanent "Thinking...".  
**Recommendation:** Add draining flag, reject new messages, wait for in-flight.

### 10.4 — Config Tokens Not Validated (🟠 Medium)
**Current:** Missing tokens cause cryptic SDK errors.  
**Status:** ✅ Fixed — explicit validation at startup with clear error message.

---

## Top 3 Recommended Next Actions

1. **Add session creation timeout** (1.2) — wrap `initialize()`/`newSession()` with 30s timeout
2. **Add session idle TTL** (9.1) — periodic sweep to clean up abandoned sessions
3. **Add event deduplication** (10.2) — track processed message `ts` values to prevent double-processing
