#!/usr/bin/env node
import "dotenv/config";
import { createSlackApp } from "./slack.js";
import { destroyAllSessions } from "./sessions.js";

async function main() {
  console.log("🚀 SlackPilot starting...");

  const app = createSlackApp();

  // Graceful shutdown — stop Slack app cleanly (#12)
  const shutdown = async () => {
    console.log("\n🛑 Shutting down...");
    destroyAllSessions();
    try { await app.stop(); } catch { /* best-effort */ }
    process.exit(0);
  };
  process.on("SIGINT", () => { shutdown(); });
  process.on("SIGTERM", () => { shutdown(); });

  // Prevent unhandled rejections from killing the process (#14)
  process.on("unhandledRejection", (reason) => {
    console.error("[fatal] Unhandled promise rejection:", reason);
  });

  await app.start();
  console.log("✅ SlackPilot is running! Send a message in Slack to talk to Copilot.");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
