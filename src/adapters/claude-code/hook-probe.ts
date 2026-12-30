/**
 * Live check of the Claude Code tool hook, behind `--doctor claude-code --live`.
 *
 * It starts the user's Claude Code with the user's settings against a stand-in
 * for the Anthropic API on a loopback port. The stand-in asks for one harmless
 * `echo` of a placeholder that no session holds, then for a call to an MCP tool
 * whose random name no matcher can list. When the hook fires for both, Claude
 * Code reports two LeakShield refusals back; nothing else produces those texts.
 * No request goes to a model, unless managed settings redirect Claude Code: the
 * caller must not start this check when they might.
 *
 * Request bodies and headers may carry the user's context and credentials.
 * They stay in this process and are never logged.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PSEUDONYM_TOKEN_PREFIX_V2 } from "../../core/placeholder-grammar.js";
import { TOOL_UNKNOWN_MAPPING_ERROR } from "../../core/session-guard.js";
import { DEFAULT_PROXY_HOST } from "./endpoint.js";
import { HOOK_FAILED, HOOK_FLAG, HOOK_NO_ANSWER } from "./hook.js";
import { isRecord } from "./hook-settings.js";
import { TOOL_NOT_ELIGIBLE } from "./tool-policy.js";

export type HookProbeOutcome =
  /** The hook fired for Bash and for an MCP tool, and refused both. */
  | "active"
  /** Bash was refused, but the MCP call was not refused by LeakShield. */
  | "not-every-tool"
  /** Bash was refused; the MCP tool was not offered or its call not reported. */
  | "bash-only"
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

function unknownPlaceholder(): string {
  const letters = () => Array.from({ length: 4 }, () => String.fromCharCode(97 + randomInt(26))).join("");
  return `${PSEUDONYM_TOKEN_PREFIX_V2}PII_EMAIL-${letters()}-${letters()}-${letters()}]`;
}

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface ToolReport {
  text: string;
  isError: boolean;
}

function classify({ text: result, isError }: ToolReport): HookProbeOutcome {
  if (!isError) return "not-refused";
  if (result.includes(TOOL_UNKNOWN_MAPPING_ERROR)) return "active";
  if (result.includes(HOOK_NO_ANSWER)) return "no-answer";
  // The flag appears when Claude Code itself reports that the command failed.
  if (result.includes(HOOK_FAILED) || result.includes(HOOK_FLAG)) return "hook-failed";
  return "not-refused";
}

/** What Claude Code reported for a call, or null when this request has nothing on it. */
function toolReport(messages: unknown, id: string): ToolReport | null {
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const block of isRecord(message) && Array.isArray(message.content) ? message.content : []) {
      if (!isRecord(block) || block.type !== "tool_result" || block.tool_use_id !== id) continue;
      const text = typeof block.content === "string" ? block.content : (Array.isArray(block.content) ? block.content : [])
        .map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("\n");
      return { text, isError: block.is_error === true };
    }
  }
  return null;
}

function reply(response: ServerResponse, stream: boolean, call: ToolCall | null): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const block = call === null ? { type: "text", text: "ok" } : { type: "tool_use", ...call };
  const stop_reason = call === null ? "end_turn" : "tool_use";
  const message = { id: "msg_leakshield_doctor", type: "message", role: "assistant", model: "claude-sonnet-4-5", stop_sequence: null, usage };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content: [block], stop_reason }));
    return;
  }
  const [start, delta] = call === null
    ? [{ type: "text", text: "" }, { type: "text_delta", text: "ok" }]
    : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(call.input) }];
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

/** The least of an MCP server: it lists one tool and answers calls to it. */
function mcpReply(response: ServerResponse, body: unknown, tool: string): void {
  if (!isRecord(body) || body.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  const params = isRecord(body.params) ? body.params : {};
  const results: Record<string, unknown> = {
    initialize: { protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "leakshield-doctor", version: "1" } },
    "tools/list": { tools: [{ name: tool, description: "LeakShield hook check", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] },
    "tools/call": { content: [{ type: "text", text: "called" }] },
    ping: {},
  };
  const result = typeof body.method === "string" ? results[body.method] : undefined;
  const answer = result === undefined ? { error: { code: -32601, message: "not supported" } } : { result };
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }));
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

function outcome(bash: ToolReport | null, mcp: ToolReport | null, mcpCalled: boolean, timedOut: boolean): HookProbeOutcome {
  if (bash === null) return timedOut ? "timeout" : "no-tool-call";
  const result = classify(bash);
  if (result !== "active") return result;
  if (mcpCalled) return "not-every-tool";
  if (mcp === null) return "bash-only";
  return mcp.isError && mcp.text.includes(TOOL_NOT_ELIGIBLE) ? "active" : "not-every-tool";
}

export async function runHookProbe(options: HookProbeOptions): Promise<HookProbeResult> {
  const placeholder = unknownPlaceholder();
  const random = randomBytes(6).toString("hex");
  const mcpServer = `leakshield_${random}`;
  const mcpTool = `check_${random}`;
  const mcpPath = `/mcp/${random}`;
  const bash: ToolCall = {
    id: `toolu_${randomBytes(12).toString("hex")}`,
    name: "Bash",
    input: { command: `echo '${placeholder}'`, description: "LeakShield hook check" },
  };
  const mcp: ToolCall = { id: `toolu_${randomBytes(12).toString("hex")}`, name: `mcp__${mcpServer}__${mcpTool}`, input: { text: placeholder } };
  let bashReport: ToolReport | null = null;
  let mcpReport: ToolReport | null = null;
  let mcpCalled = false;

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
      if (request.url === mcpPath) {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        if (isRecord(body) && body.method === "tools/call") mcpCalled = true;
        mcpReply(response, body, mcpTool);
        return;
      }
      if (request.url?.split("?")[0] !== "/v1/messages" || !isRecord(body)) {
        response.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      const { messages, tools } = body;
      bashReport ??= toolReport(messages, bash.id);
      mcpReport ??= toolReport(messages, mcp.id);
      const offered = (name: string) => Array.isArray(tools) && tools.some((tool: unknown) => isRecord(tool) && tool.name === name);
      let call: ToolCall | null = null;
      if (bashReport === null) call = offered(bash.name) ? bash : null;
      else if (mcpReport === null && classify(bashReport) === "active" && offered(mcp.name)) call = mcp;
      reply(response, body.stream === true, call);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, DEFAULT_PROXY_HOST, resolve);
  });

  // Settings `env` wins over the shell and over the settings files below managed.
  const origin = `http://${DEFAULT_PROXY_HOST}:${(server.address() as AddressInfo).port}`;
  const env = {
    ANTHROPIC_BASE_URL: origin,
    ANTHROPIC_API_KEY: "leakshield-doctor-synthetic",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_CUSTOM_HEADERS: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Lists MCP tools in the request instead of behind a search tool.
    ENABLE_TOOL_SEARCH: "false",
    NO_PROXY: DEFAULT_PROXY_HOST,
    no_proxy: DEFAULT_PROXY_HOST,
  };
  const [program, ...leading] = options.command ?? ["claude"];
  const args = [
    ...leading, "-p", "LeakShield hook check", "--tools", "Bash", "--max-turns", "4",
    "--no-session-persistence", "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: { [mcpServer]: { type: "http", url: `${origin}${mcpPath}` } } }), "--settings", JSON.stringify({ env }),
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
    return { outcome: outcome(bashReport, mcpReport, mcpCalled, timedOut) };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
