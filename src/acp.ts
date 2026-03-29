import * as acp from "@agentclientprotocol/sdk";
import { spawn, ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { config } from "./config.js";

export interface CopilotSession {
  sessionId: string;
  connection: acp.ClientSideConnection;
  process: ChildProcess;
}

// Use WeakMap instead of `any` monkey-patching for collector setter (#8)
type CollectorSetter = (fn: ((text: string) => void) | null) => void;
const collectors = new WeakMap<CopilotSession, CollectorSetter>();

// Track per-session prompt-in-flight to prevent concurrent corruption (#2)
const promptInFlight = new WeakMap<CopilotSession, boolean>();

/**
 * Spawn a Copilot CLI process in ACP mode and establish a connection.
 * Returns a session that can receive prompts via sendPrompt().
 */
export async function createCopilotSession(
  onPermissionRequest: (
    params: acp.RequestPermissionRequest
  ) => Promise<acp.RequestPermissionResponse>
): Promise<CopilotSession> {
  const copilotProcess = spawn(
    config.copilot.cliPath,
    ["--acp", "--stdio"],
    {
      stdio: ["pipe", "pipe", "inherit"],
      cwd: config.copilot.workDir,
      env: {
        ...process.env,
        COPILOT_ALLOW_ALL:
          config.permissionPolicy === "auto-approve" ? "true" : "false",
      },
    }
  );

  // Handle child process errors (#4)
  copilotProcess.on("error", (err) => {
    console.error(`[acp] Copilot process error:`, err.message);
  });
  copilotProcess.on("exit", (code, signal) => {
    if (code !== 0 && code !== null) {
      console.warn(`[acp] Copilot process exited: code=${code} signal=${signal}`);
    }
  });

  if (!copilotProcess.stdin || !copilotProcess.stdout) {
    throw new Error("Failed to start Copilot CLI with piped stdio");
  }

  const output = Writable.toWeb(
    copilotProcess.stdin
  ) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(
    copilotProcess.stdout
  ) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(output, input);

  let responseCollector: ((text: string) => void) | null = null;

  const client: acp.Client = {
    async requestPermission(params) {
      return onPermissionRequest(params);
    },

    async sessionUpdate(params) {
      const update = params.update;
      if (update && "sessionUpdate" in update) {
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text"
        ) {
          responseCollector?.(update.content.text);
        }
      }
    },
  };

  const connection = new acp.ClientSideConnection(
    (_agent) => client,
    stream
  );

  // Timeout wrapper for session creation steps
  const creationTimeout = config.sessionCreationTimeoutMs;
  async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`${label} timed out after ${creationTimeout}ms`)),
          creationTimeout
        )
      ),
    ]);
  }

  await withTimeout(
    connection.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    }),
    "ACP initialize"
  );

  const sessionResult = await withTimeout(
    connection.newSession({
      cwd: config.copilot.workDir,
      mcpServers: [],
    }),
    "ACP newSession"
  );

  const session: CopilotSession = {
    sessionId: sessionResult.sessionId,
    connection,
    process: copilotProcess,
  };

  collectors.set(session, (fn) => { responseCollector = fn; });
  promptInFlight.set(session, false);

  return session;
}

/**
 * Send a prompt to an existing Copilot session and collect the full response.
 * If onChunk is provided, it is called with each text chunk as it arrives.
 */
export async function sendPrompt(
  session: CopilotSession,
  text: string,
  onChunk?: (chunk: string) => void
): Promise<string> {
  // Prevent concurrent prompts on the same session (#2)
  if (promptInFlight.get(session)) {
    throw new Error("Session busy — wait for the current prompt to finish");
  }

  const setCollector = collectors.get(session);
  if (!setCollector) throw new Error("Invalid session — no collector registered");

  promptInFlight.set(session, true);
  let fullResponse = "";
  let timeoutId: ReturnType<typeof setTimeout>;

  setCollector((chunk: string) => {
    fullResponse += chunk;
    onChunk?.(chunk);
  });

  try {
    await Promise.race([
      session.connection.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: "text", text }],
      }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("Copilot timed out (5 min)")),
          300_000
        );
      }),
    ]);

    return fullResponse || "(Copilot returned an empty response)";
  } finally {
    clearTimeout(timeoutId!); // Cancel phantom timer (#13)
    setCollector(null);
    promptInFlight.set(session, false);
  }
}

/**
 * Destroy a Copilot session, cleaning up the child process.
 */
export function destroySession(session: CopilotSession): void {
  try {
    session.process.stdin?.end();
    session.process.kill("SIGTERM");
  } catch {
    // Best-effort cleanup
  }
  collectors.delete(session);
  promptInFlight.delete(session);
}
