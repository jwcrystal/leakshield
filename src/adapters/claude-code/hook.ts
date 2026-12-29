/**
 * Claude Code PreToolUse command hook (ADR-0005). It carries a tool call to the
 * proxy and the answer back; every rule and every mapping stays in the proxy.
 *
 * It never returns "allow" or "ask": the rewritten input alone leaves the
 * user's permission prompt in place. When the proxy cannot answer, a call that
 * may hold a placeholder is denied. Any failure of the hook itself exits 2,
 * because Claude Code runs the tool after exit 0 with unreadable output, even
 * with `onFailure: "block"`.
 */
import { Agent, request } from "node:http";
import { DEFAULT_PROXY_HOST, DEFAULT_PROXY_PORT } from "./endpoint.js";
import { defaultTokenDir, readToken, tokenFilePath, TOOL_RESTORE_PATH } from "./tool-restore.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** Wider than the core's own checks: whatever they could act on goes to the proxy. */
const MAY_HOLD_PLACEHOLDER = /SGP[12]/i;

const HOOK_FAILED = "LeakShield blocked this tool call because its Claude Code hook failed; the tool did not run. Tell the user.";

export interface HookResult {
  exitCode: 0 | 2;
  stdout: string;
  stderr: string;
}

export interface HookOptions {
  port: number;
  tokenDir: string;
  timeoutMs?: number;
}

type Answer = { updatedInput: Record<string, unknown> } | { refusal: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function output(fields: Record<string, unknown>): HookResult {
  return { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } }), stderr: "" };
}

function failed(): HookResult {
  return { exitCode: 2, stdout: "", stderr: `${HOOK_FAILED}\n` };
}

function unreachable(port: number): string {
  return `LeakShield blocked this tool call; the tool did not run.\n- Reason: its arguments may hold a placeholder, and the LeakShield proxy on port ${port} gave no usable answer.\n- Tell the user to check that the proxy is running and that the hook names the same port. Do not ask for or write the real value.`;
}

/** Null for anything but one complete, well-formed answer. */
async function askProxy(body: string, token: string, options: HookOptions): Promise<Answer | null> {
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const sent = request({
        host: DEFAULT_PROXY_HOST,
        port: options.port,
        path: TOOL_RESTORE_PATH,
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        // An own agent: the global one may follow HTTP_PROXY (NODE_USE_ENV_PROXY).
        agent: new Agent(),
        signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      }, (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          reject(new Error("status"));
          return;
        }
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      sent.on("error", reject);
      sent.end(body);
    });
    const answer: unknown = JSON.parse(text);
    if (!isRecord(answer) || Object.keys(answer).length !== 1) return null;
    if (isRecord(answer.updatedInput)) return { updatedInput: answer.updatedInput };
    if (typeof answer.refusal === "string") return { refusal: answer.refusal };
    return null;
  } catch {
    return null;
  }
}

export async function runToolRestoreHook(stdin: string, options: HookOptions): Promise<HookResult> {
  try {
    const event: unknown = JSON.parse(stdin);
    if (!isRecord(event) || event.hook_event_name !== "PreToolUse") return failed();
    const { session_id, tool_name, tool_input } = event;
    if (typeof session_id !== "string" || typeof tool_name !== "string" || tool_input === undefined) return failed();
    // Serialized again rather than searched as sent: JSON escapes could hide the prefix.
    const before = JSON.stringify(tool_input);
    if (!MAY_HOLD_PLACEHOLDER.test(before)) return { exitCode: 0, stdout: "", stderr: "" };

    const token = readToken(tokenFilePath(options.tokenDir, options.port));
    const answer = token === null ? null : await askProxy(JSON.stringify({ session_id, tool_name, tool_input }), token, options);
    if (answer === null) return output({ permissionDecision: "deny", permissionDecisionReason: unreachable(options.port) });
    if ("refusal" in answer) return output({ permissionDecision: "deny", permissionDecisionReason: answer.refusal });
    if (JSON.stringify(answer.updatedInput) === before) return { exitCode: 0, stdout: "", stderr: "" };
    return output({ updatedInput: answer.updatedInput });
  } catch {
    return failed();
  }
}

function hookPort(args: readonly string[]): number | null {
  const index = args.indexOf("--port");
  if (index === -1) return DEFAULT_PROXY_PORT;
  const port = Number(args[index + 1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export async function runClaudeCodeHook(args: readonly string[]): Promise<void> {
  // Until the whole answer is written, every way out must block the tool.
  process.exitCode = 2;
  process.stdout.on("error", () => { process.exitCode = 2; });
  const port = hookPort(args);
  if (port === null) {
    process.stderr.write("LeakShield blocked this tool call: the hook's --port must be an integer from 1 to 65535. Tell the user.\n");
    return;
  }
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  } catch {
    process.stderr.write(`${HOOK_FAILED}\n`);
    return;
  }
  const result = await runToolRestoreHook(Buffer.concat(chunks).toString("utf8"), { port, tokenDir: defaultTokenDir() });
  if (result.stderr !== "") process.stderr.write(result.stderr);
  if (result.exitCode !== 0) return;
  await new Promise<void>((resolve) => {
    process.stdout.write(result.stdout, (error) => {
      if (!error) process.exitCode = 0;
      resolve();
    });
  });
}
