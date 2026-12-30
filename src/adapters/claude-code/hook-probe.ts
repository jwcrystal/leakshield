/**
 * Live check of the Claude Code tool hook, behind `--doctor claude-code --live`.
 *
 * It starts the user's Claude Code with the user's settings against a stand-in
 * for the Anthropic API on a loopback port. The stand-in asks for one harmless
 * `echo` of a placeholder that no session holds. When the hook fires and
 * reaches the proxy, Claude Code reports the proxy's refusal back; nothing else
 * produces that text. No request goes to a model.
 *
 * Request bodies and headers may carry the user's context and credentials.
 * They stay in this process and are never logged.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PSEUDONYM_TOKEN_PREFIX_V2 } from "../../core/placeholder-grammar.js";
import { TOOL_UNKNOWN_MAPPING_ERROR } from "../../core/session-guard.js";
import { DEFAULT_PROXY_HOST } from "./endpoint.js";
import { HOOK_FAILED, HOOK_FLAG, HOOK_NO_ANSWER } from "./hook.js";
import { isRecord } from "./hook-settings.js";

export type HookProbeOutcome =
  /** The hook fired and the running proxy refused the call. */
  | "active"
  /** The hook fired, but the proxy gave it no usable answer. */
  | "no-answer"
  /** The hook command failed or could not start. */
  | "hook-failed"
  /** The call came back without a LeakShield refusal. */
  | "not-refused"
  /** Claude Code ended without reporting the test call. */
  | "no-tool-call"
  | "timeout";

export interface HookProbeResult {
  outcome: HookProbeOutcome;
}

export interface HookProbeOptions {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Program and leading arguments; the default is `claude` from PATH. */
  command?: readonly string[];
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const CALL_ID = "toolu_leakshield_doctor";

function unknownPlaceholder(): string {
  const letters = () => Array.from({ length: 4 }, () => String.fromCharCode(97 + randomInt(26))).join("");
  return `${PSEUDONYM_TOKEN_PREFIX_V2}PII_EMAIL-${letters()}-${letters()}-${letters()}]`;
}

function classify(result: string): HookProbeOutcome {
  if (result.includes(TOOL_UNKNOWN_MAPPING_ERROR)) return "active";
  if (result.includes(HOOK_NO_ANSWER)) return "no-answer";
  // The flag appears when Claude Code itself reports that the command failed.
  if (result.includes(HOOK_FAILED) || result.includes(HOOK_FLAG)) return "hook-failed";
  return "not-refused";
}

/** The reported text of the test call, or null when this request has none. */
function toolResult(messages: unknown): string | null {
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const block of isRecord(message) && Array.isArray(message.content) ? message.content : []) {
      if (!isRecord(block) || block.type !== "tool_result" || block.tool_use_id !== CALL_ID) continue;
      if (typeof block.content === "string") return block.content;
      return (Array.isArray(block.content) ? block.content : [])
        .map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n");
    }
  }
  return null;
}

function reply(response: ServerResponse, stream: boolean, command: string | null): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const input = { command, description: "LeakShield hook check" };
  const block = command === null ? { type: "text", text: "ok" } : { type: "tool_use", id: CALL_ID, name: "Bash", input };
  const stop_reason = command === null ? "end_turn" : "tool_use";
  const message = { id: "msg_leakshield_doctor", type: "message", role: "assistant", model: "claude-sonnet-4-5", stop_sequence: null, usage };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content: [block], stop_reason }));
    return;
  }
  const [start, delta] = command === null
    ? [{ type: "text", text: "" }, { type: "text_delta", text: "ok" }]
    : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(input) }];
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" })
    .end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

function stop(child: ChildProcess): void {
  try {
    // Its own process group, so hooks and tools it started end with it.
    if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export async function runHookProbe(options: HookProbeOptions): Promise<HookProbeResult> {
  const placeholder = unknownPlaceholder();
  let reported: string | null = null;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("error", () => response.destroy());
    request.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_REQUEST_BYTES) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch { /* answered as an unknown request below */ }
      if (request.url?.split("?")[0] !== "/v1/messages" || !isRecord(body)) {
        response.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      reported ??= toolResult(body.messages);
      const hasBash = Array.isArray(body.tools) && body.tools.some((tool: unknown) => isRecord(tool) && tool.name === "Bash");
      reply(response, body.stream === true, hasBash && reported === null ? `echo '${placeholder}'` : null);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, DEFAULT_PROXY_HOST, resolve);
  });

  // Settings `env` wins over the shell and over the settings files below managed.
  const env = {
    ANTHROPIC_BASE_URL: `http://${DEFAULT_PROXY_HOST}:${(server.address() as AddressInfo).port}`,
    ANTHROPIC_API_KEY: "leakshield-doctor-synthetic",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_CUSTOM_HEADERS: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    NO_PROXY: DEFAULT_PROXY_HOST,
    no_proxy: DEFAULT_PROXY_HOST,
  };
  const [program, ...leading] = options.command ?? ["claude"];
  const args = [
    ...leading, "-p", "LeakShield hook check", "--tools", "Bash", "--max-turns", "3",
    "--no-session-persistence", "--strict-mcp-config", "--settings", JSON.stringify({ env }),
  ];
  try {
    const timedOut = await new Promise<boolean>((resolve) => {
      const child = spawn(program, args, {
        cwd: options.cwd,
        // CLAUDECODE makes Claude Code refuse to start inside another session.
        env: { ...options.env, ...env, CLAUDECODE: undefined },
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      const timer = setTimeout(() => {
        stop(child);
        resolve(true);
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        resolve(false);
      };
      child.once("error", finish);
      child.once("exit", finish);
    });
    if (reported !== null) return { outcome: classify(reported) };
    return { outcome: timedOut ? "timeout" : "no-tool-call" };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
