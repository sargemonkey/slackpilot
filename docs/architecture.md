# SlackPilot Architecture

## System Overview

SlackPilot is a Slack bot that wraps GitHub Copilot CLI via the Agent Client Protocol (ACP). Each Slack thread gets its own Copilot CLI subprocess, and streaming responses are pushed back to Slack in real-time.

## High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                          SLACK WORKSPACE                                │
│                                                                         │
│   👤 User sends DM          👤 User @mentions bot in channel            │
│       │                              │                                  │
│       └──────────┬───────────────────┘                                  │
│                  ▼                                                      │
│        ┌─────────────────┐                                              │
│        │  Slack Platform  │  (Socket Mode WebSocket — outbound only)    │
│        └────────┬────────┘                                              │
└─────────────────┼───────────────────────────────────────────────────────┘
                  │  Events: message.im, app_mention
                  │  API: chat.postMessage, chat.update
                  ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                        SLACKPILOT PROCESS                               │
│                                                                         │
│  ┌──────────┐    ┌───────────┐    ┌────────────┐    ┌───────────────┐  │
│  │ index.ts │───▶│  slack.ts  │───▶│  bridge.ts  │───▶│  sessions.ts  │ │
│  │          │    │           │    │            │    │               │  │
│  │ Bootstrap│    │ Bolt App  │    │ Orchestrate│    │ Map<key,      │  │
│  │ Shutdown │    │ Socket    │    │ Commands   │    │   Session>    │  │
│  │          │    │ Mode      │    │ Streaming  │    │ LRU eviction  │  │
│  └──────────┘    └───────────┘    │ Errors     │    └───────┬───────┘  │
│                                   └─────┬──────┘            │          │
│                                         │                   │          │
│  ┌──────────┐                          │            ┌──────▼───────┐  │
│  │config.ts │ ◄── .env                 │            │   acp.ts     │  │
│  │          │ ◄── config.json          └────────────▶              │  │
│  │ Tokens   │                                       │ ACP Client   │  │
│  │ Paths    │                                       │ Spawn CLI    │  │
│  │ Limits   │                                       │ Stream chunks│  │
│  └──────────┘                                       └──────┬───────┘  │
│                                                             │          │
└─────────────────────────────────────────────────────────────┼──────────┘
                                                              │
                                          stdio (NDJSON/ACP)  │
                                                              ▼
                                                 ┌────────────────────┐
                                                 │  copilot --acp     │
                                                 │    --stdio          │
                                                 │                    │
                                                 │  GitHub Copilot    │
                                                 │  CLI Process       │
                                                 │  (one per thread)  │
                                                 └────────────────────┘
```

## Module Responsibilities

| Module | Role | Key Exports |
|--------|------|-------------|
| `index.ts` | Entry point, bootstrap, graceful shutdown | — |
| `config.ts` | Load config from `.env` / JSON files, normalize defaults | `config` |
| `slack.ts` | Slack Bolt app with Socket Mode, event routing | `createSlackApp()` |
| `bridge.ts` | Orchestration: commands, streaming, error handling | `handleSlackMessage()` |
| `sessions.ts` | Per-thread session map with max-session eviction | `getOrCreateSession()`, `removeSession()`, `destroyAllSessions()`, `getSessionCount()` |
| `acp.ts` | Spawn Copilot CLI, ACP protocol, prompt/stream | `createCopilotSession()`, `sendPrompt()`, `destroySession()` |

## Message Flow

```
 ┌──────┐      ┌──────────┐      ┌──────────┐      ┌────────────┐      ┌──────────┐
 │ User │      │ slack.ts  │      │bridge.ts │      │sessions.ts │      │  acp.ts  │
 └──┬───┘      └────┬─────┘      └────┬─────┘      └─────┬──────┘      └────┬─────┘
    │               │                  │                   │                  │
    │  DM / @mention│                  │                   │                  │
    │──────────────▶│                  │                   │                  │
    │               │                  │                   │                  │
    │               │ handleSlackMsg() │                   │                  │
    │               │─────────────────▶│                   │                  │
    │               │                  │                   │                  │
    │               │                  │ "🤔 Thinking..."  │                  │
    │◀ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│(chat.postMessage) │                  │
    │               │                  │                   │                  │
    │               │                  │ getOrCreateSession │                  │
    │               │                  │──────────────────▶│                  │
    │               │                  │                   │                  │
    │               │                  │                   │createCopilotSession
    │               │                  │                   │─────────────────▶│
    │               │                  │                   │                  │
    │               │                  │                   │                  │──┐ spawn
    │               │                  │                   │                  │  │ copilot
    │               │                  │                   │                  │◀─┘ --acp
    │               │                  │                   │                  │
    │               │                  │                   │◀─────── session ─│
    │               │                  │◀──────── session ─│                  │
    │               │                  │                   │                  │
    │               │                  │ sendPrompt(text)   │                  │
    │               │                  │──────────────────────────────────────▶│
    │               │                  │                   │                  │
    │               │                  │     streaming chunks (sessionUpdate) │
    │               │                  │◀ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│
    │               │                  │                   │                  │
    │  chat.update  │                  │                   │                  │
    │◀ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│ (every 1.5s)     │                  │
    │               │                  │                   │                  │
    │  final update │                  │                   │                  │
    │◀ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│                   │                  │
    │               │                  │                   │                  │
```

## Session Lifecycle

```
  New thread message
         │
         ▼
  ┌──────────────┐     yes    ┌─────────────────┐
  │ Session exists│──────────▶│ Return existing  │
  │ for thread?   │           │ session          │
  └──────┬───────┘           └─────────────────┘
         │ no
         ▼
  ┌──────────────┐     yes    ┌─────────────────┐
  │ At max        │──────────▶│ Evict oldest     │
  │ sessions?     │           │ session (FIFO)   │
  └──────┬───────┘           └────────┬──────────┘
         │ no                         │
         ▼                            ▼
  ┌──────────────────────────────────────┐
  │ Spawn copilot --acp --stdio          │
  │ Initialize ACP connection            │
  │ Create ACP session                   │
  │ Store in Map<channelId:threadTs>     │
  └──────────────────────────────────────┘

  Session destroyed on:
    • /slackpilot-reset command
    • Unrecoverable error
    • Max-session eviction
    • Process shutdown (SIGINT/SIGTERM)
```

## Configuration Resolution

```
  Priority (highest → lowest):

  ┌─────────────────────────────────┐
  │  1. JSON config file            │
  │     ./config.json               │
  │     ~/.copilot/slackpilot-      │
  │       config.json               │
  │     ~/.copilot/slackpilot/      │
  │       config.json               │
  ├─────────────────────────────────┤
  │  2. Environment variables       │
  │     SLACK_BOT_TOKEN             │
  │     SLACK_APP_TOKEN             │
  │     COPILOT_CLI_PATH            │
  │     COPILOT_WORK_DIR            │
  │     PERMISSION_POLICY           │
  │     MAX_SESSIONS                │
  ├─────────────────────────────────┤
  │  3. Built-in defaults           │
  │     cliPath: "copilot"          │
  │     workDir: process.cwd()      │
  │     permissionPolicy:           │
  │       "auto-approve"            │
  │     maxSessions: 5              │
  └─────────────────────────────────┘
```

## Protocols & Communication

| Connection | Protocol | Transport | Format |
|-----------|----------|-----------|--------|
| Slack ↔ SlackPilot | Slack API | Socket Mode (WebSocket, outbound) | JSON |
| SlackPilot ↔ Copilot CLI | ACP (Agent Client Protocol) | stdio pipes | NDJSON |

## Key Design Decisions

- **Socket Mode**: No public HTTP endpoint needed — the bot connects outbound to Slack
- **One process per thread**: Each Slack conversation thread gets its own `copilot --acp --stdio` subprocess with independent context
- **Streaming updates**: Copilot's response is streamed back via ACP `sessionUpdate` events and pushed to Slack every 1.5s via `chat.update`
- **Message truncation**: Responses are capped at 3900 characters (Slack's limit is ~4000)
- **In-memory sessions**: No persistence — sessions are lost on restart
- **Permission delegation**: Tool permission requests from Copilot are either auto-approved or denied based on config
