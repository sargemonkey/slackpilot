---
applyTo: "**"
---

# SlackPilot - Copilot Custom Instructions

You are working in the SlackPilot project — a Slack bot that wraps Copilot CLI via the Agent Client Protocol (ACP).

## Project Overview

SlackPilot lets users control Copilot CLI from Slack. It spawns `copilot --acp --stdio` as a child process, communicates via ACP (NDJSON over stdio), and bridges messages between Slack and Copilot.

## Architecture

- **src/index.ts** — Entry point. Starts the Slack Bolt app and handles graceful shutdown.
- **src/slack.ts** — Slack Bolt app using Socket Mode. Handles DMs (`message.im`) and @mentions (`app_mention`).
- **src/bridge.ts** — Routes Slack messages to ACP prompts. Handles streaming response updates via `chat.update`, built-in commands (`/slackpilot-help`, `/slackpilot-reset`, `/slackpilot-status`), and error handling.
- **src/acp.ts** — Spawns `copilot --acp --stdio` and manages the ACP protocol. Creates sessions, sends prompts, collects streaming chunks via `sessionUpdate` callbacks.
- **src/sessions.ts** — Manages one Copilot session per Slack thread. LRU eviction when `MAX_SESSIONS` is reached.
- **src/config.ts** — Loads environment variables from `.env`.

## Key Dependencies

- `@slack/bolt` — Slack app framework (Socket Mode)
- `@agentclientprotocol/sdk` — ACP client for communicating with Copilot CLI
- `dotenv` — Environment variable loading

## When Helping with Setup

If a user asks for help setting up SlackPilot, guide them through these steps in order:

### Step 1: Prerequisites Check
```bash
node --version    # Must be 18+
copilot --version # Must be installed and authenticated
```

### Step 2: Install
Offer all options and recommend npx for quick start:
- **npx (quickest)**: `npx slackpilot` — no install needed
- **Global**: `npm install -g slackpilot` then `slackpilot`
- **From source**: `git clone`, `npm install`, `npm run build`, `npm start`

### Step 3: Create Slack App
Direct them to https://api.slack.com/apps and walk through:
1. Create New App → From Scratch
2. Enable Socket Mode (Settings → Socket Mode)
3. Generate App-Level Token with `connections:write` scope → save as `SLACK_APP_TOKEN`
4. Add Bot Token Scopes (OAuth & Permissions):
   - `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`
5. Enable Event Subscriptions → Subscribe to: `app_mention`, `message.im`
6. Enable App Home → Messages Tab → Allow messages
7. Install to Workspace → copy Bot Token as `SLACK_BOT_TOKEN`

### Step 4: Configure
Offer both options:
- **Config file (recommended)**: Create `~/.copilot/slackpilot-config.json` with tokens. See `config.example.json`.
- **Environment variables**: Set `SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN` before running.
- **`.env` file**: For source installs only. Copy `.env.example` to `.env`.

### Step 5: Run
```bash
npx slackpilot          # if using config file or env vars
# or
npm start               # if running from source
```

### Step 6: Verify
Have them DM the bot in Slack with "Hello!" and confirm they get a response.

## When Helping with Issues

- **Bot not responding**: Check that Socket Mode is enabled, tokens are correct, events are subscribed.
- **"Failed to start Copilot CLI"**: Verify `copilot` is on PATH and authenticated (`copilot --version`).
- **Timeouts**: Default is 5 minutes. Complex tasks may need the timeout increased in `acp.ts`.
- **Permission errors**: Check `PERMISSION_POLICY` in `.env`. Set to `auto-approve` for full tool access.

## Code Conventions

- TypeScript with strict mode
- ES Modules (`"type": "module"` in package.json)
- Node16 module resolution
- ACP SDK types from `@agentclientprotocol/sdk` (re-exported from schema)
