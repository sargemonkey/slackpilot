import "dotenv/config";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

interface ConfigFile {
  slack?: { botToken?: string; appToken?: string };
  copilot?: { cliPath?: string; workDir?: string };
  permissionPolicy?: "auto-approve" | "deny" | "ask";
  maxSessions?: number;
  sessionCreationTimeoutMs?: number;
  sessionIdleTtlMs?: number;
  permissionTimeoutMs?: number;
}

function loadConfigFile(): ConfigFile {
  // Check for config.json in: CWD, ~/.copilot/, same dir as package
  const candidates = [
    resolve(process.cwd(), "config.json"),
    resolve(process.env.HOME ?? process.env.USERPROFILE ?? "", ".copilot", "slackpilot-config.json"),
    resolve(process.env.HOME ?? process.env.USERPROFILE ?? "", ".copilot", "slackpilot", "config.json"),
  ];

  for (const path of candidates) {
    if (existsSync(path)) {
      try {
        const raw = readFileSync(path, "utf-8");
        console.log(`[config] Loaded config from ${path}`);
        return JSON.parse(raw) as ConfigFile;
      } catch (err) {
        console.warn(`[config] Failed to parse ${path}:`, err);
      }
    }
  }

  return {};
}

const file = loadConfigFile();

// Validate permission policy (#9)
const rawPolicy = file.permissionPolicy ?? process.env.PERMISSION_POLICY ?? "auto-approve";
if (rawPolicy !== "auto-approve" && rawPolicy !== "deny" && rawPolicy !== "ask") {
  console.error(`❌ Invalid PERMISSION_POLICY: "${rawPolicy}". Must be "auto-approve", "deny", or "ask".`);
  process.exit(1);
}

function safeParseInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

// Parse max sessions safely (#10)
const maxSessions = safeParseInt(
  file.maxSessions?.toString() ?? process.env.MAX_SESSIONS,
  5
);

// Resolve and validate workDir — fall back to cwd if invalid
const rawWorkDir = file.copilot?.workDir ?? process.env.COPILOT_WORK_DIR ?? process.cwd();
const workDir = existsSync(rawWorkDir) ? rawWorkDir : (() => {
  console.warn(`[config] workDir "${rawWorkDir}" does not exist, falling back to ${process.cwd()}`);
  return process.cwd();
})();

export const config = {
  slack: {
    botToken: file.slack?.botToken ?? process.env.SLACK_BOT_TOKEN ?? "",
    appToken: file.slack?.appToken ?? process.env.SLACK_APP_TOKEN ?? "",
  },
  copilot: {
    cliPath: file.copilot?.cliPath ?? process.env.COPILOT_CLI_PATH ?? "copilot",
    workDir,
  },
  permissionPolicy: rawPolicy as "auto-approve" | "deny" | "ask",
  maxSessions,
  sessionCreationTimeoutMs: file.sessionCreationTimeoutMs ??
    safeParseInt(process.env.SESSION_CREATION_TIMEOUT_MS, 60_000),
  sessionIdleTtlMs: file.sessionIdleTtlMs ??
    safeParseInt(process.env.SESSION_IDLE_TTL_MS, 48 * 60 * 60 * 1000), // 48 hours
  permissionTimeoutMs: file.permissionTimeoutMs ??
    safeParseInt(process.env.PERMISSION_TIMEOUT_MS, 120_000), // 2 minutes
};

// Validate required tokens (#5)
if (!config.slack.botToken || !config.slack.appToken) {
  console.error(
    "❌ Missing required Slack tokens. Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN " +
    "in .env, environment, or config.json."
  );
  process.exit(1);
}
