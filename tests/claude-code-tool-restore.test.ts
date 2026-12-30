// Component under test: the channel between Claude Code's PreToolUse hook and
// the proxy (ADR-0005): the tool-restore route (proxy.ts), its key file
// and sealing (tool-restore.ts) and the hook command (hook.ts, cli.ts). A real proxy mints
// the placeholders and only the upstream is fake. No Claude Code runs here, so
// nothing below says that Claude Code obeys the hook's output.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runToolRestoreHook, type HookResult } from "../src/adapters/claude-code/hook.js";
import { createClaudeCodeProxy, startClaudeCodeProxy, type ClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { keyFilePath, open, REQUEST_CONTEXT, responseContext, seal, TOOL_RESTORE_PATH } from "../src/adapters/claude-code/tool-restore.js";
import { PSEUDONYM_TOKEN_PREFIX_V2 } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
const SECRET = "FICTIONAL_PROJECT_WORD";
const KEY = "5a".repeat(32);
const OTHER_KEY = "a5".repeat(32);
const PLACEHOLDER = new RegExp(`${PSEUDONYM_TOKEN_PREFIX_V2.replace(/[[\]]/g, "\\$&")}[^\\]]+\\]`);
const config: GuardConfig = {
  nda_keywords: [SECRET],
  private_domains: [],
  custom_rules: [],
  settings: { max_chars: 200000, show_line_numbers: true, preview_length: 60, encoding_depth: 0 },
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "leakshield-hook-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An upstream that records what would have left the machine. */
function upstream() {
  const sent: Array<{ url: string; body: string; authorization: string | null }> = [];
  const fetchImpl = (async (request: Request) => {
    sent.push({ url: request.url, body: await request.text(), authorization: request.headers.get("authorization") });
    return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "c", content: [] }), {
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const messages = {
  method: "POST",
  headers: { "content-type": "application/json", "x-claude-code-session-id": SESSION },
  body: JSON.stringify({ model: "c", max_tokens: 9, messages: [{ role: "user", content: `use ${SECRET} here` }] }),
};

function placeholderIn(sent: Array<{ body: string }>): string {
  const token = PLACEHOLDER.exec(sent.at(-1)?.body ?? "")?.[0];
  if (token === undefined) throw new Error("no placeholder minted");
  return token;
}

describe("tool-restore route", () => {
  async function setup(toolRestoreKey: string | undefined = KEY) {
    const { sent, fetchImpl } = upstream();
    const lines: string[] = [];
    const proxy = createClaudeCodeProxy({ config, fetch: fetchImpl, log: (line) => lines.push(line), toolRestoreKey });
    cleanups.push(() => proxy.dispose());
    await proxy.handle(new Request("http://127.0.0.1:8787/v1/messages", messages));
    const token = placeholderIn(sent);
    sent.length = 0;
    return { proxy, sent, lines, token };
  }
  const send = (proxy: ClaudeCodeProxy, body: BodyInit, headers: Record<string, string> = {}) =>
    proxy.handle(new Request(`http://127.0.0.1:8787${TOOL_RESTORE_PATH}`, { method: "POST", headers, body }));
  /** Seals a call as the hook does and opens the answer with the same key. */
  async function post(proxy: ClaudeCodeProxy, body: unknown) {
    const sealed = seal(KEY, REQUEST_CONTEXT, typeof body === "string" ? body : JSON.stringify(body));
    const response = await send(proxy, new Uint8Array(sealed));
    const raw = Buffer.from(await response.arrayBuffer());
    const text = open(KEY, responseContext(sealed), raw);
    return { status: response.status, headers: response.headers, raw, body: text === null ? null : JSON.parse(text) };
  }
  const call = (tool_name: string, tool_input: unknown, session_id: unknown = SESSION) => ({ session_id, tool_name, tool_input });

  it("returns the restored input and contacts no upstream", async () => {
    const { proxy, sent, token } = await setup();
    const response = await post(proxy, call("Write", { file_path: "/w/a", content: `x ${token}` }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.body).toEqual({ updatedInput: { file_path: "/w/a", content: `x ${SECRET}` } });
    expect(sent).toEqual([]);
  });

  const sealedCall = (token: string, key = KEY, context = REQUEST_CONTEXT) =>
    seal(key, context, JSON.stringify(call("Write", { file_path: "/w/a", content: token })));
  const flip = (sealed: Buffer, index: number) => {
    const copy = Buffer.from(sealed);
    copy[index < 0 ? copy.length + index : index] ^= 1;
    return copy;
  };
  it.each<[string, (token: string) => Buffer]>([
    ["empty", () => Buffer.alloc(0)],
    ["shorter than a seal", () => Buffer.alloc(27)],
    ["plain JSON", (t) => Buffer.from(JSON.stringify(call("Write", { file_path: "/w/a", content: t })))],
    ["sealed with another key", (t) => sealedCall(t, OTHER_KEY)],
    ["sealed for another purpose", (t) => sealedCall(t, KEY, responseContext(Buffer.alloc(0)))],
    ["changed in the nonce", (t) => flip(sealedCall(t), 0)],
    ["changed in the text", (t) => flip(sealedCall(t), 20)],
    ["changed in the tag", (t) => flip(sealedCall(t), -1)],
  ])("answers 401 without mapping details to a body that is %s", async (_name, build) => {
    const { proxy, token } = await setup();
    const response = await send(proxy, new Uint8Array(build(token)));
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(token);
    expect(JSON.parse(text)).toEqual({ refusal: expect.stringContaining("LeakShield") });
  });

  it("refuses a well-sealed call when the proxy has no key", async () => {
    const { fetchImpl } = upstream();
    const proxy = createClaudeCodeProxy({ config, fetch: fetchImpl, log: () => {} });
    cleanups.push(() => proxy.dispose());
    expect((await post(proxy, call("Read", { file_path: "/w/a" }))).status).toBe(401);
  });

  it("answers in a form only this request's sender can open", async () => {
    const { proxy, token } = await setup();
    const answer = await post(proxy, call("Write", { file_path: "/w/a", content: token }));
    expect(answer.body).toEqual({ updatedInput: { file_path: "/w/a", content: SECRET } });
    expect(answer.raw.toString("latin1")).not.toContain(SECRET);
    expect(open(KEY, responseContext(sealedCall(token)), answer.raw)).toBeNull();
    expect(open(KEY, REQUEST_CONTEXT, answer.raw)).toBeNull();
  });

  it("applies the body limit to the call, not to its seal", async () => {
    const { fetchImpl } = upstream();
    const body = JSON.stringify(call("Read", { file_path: "/w/a" }));
    for (const [cap, status] of [[body.length, 200], [body.length - 1, 401]]) {
      const limited = { ...config, settings: { ...config.settings, max_body_bytes: cap } };
      const proxy = createClaudeCodeProxy({ config: limited, fetch: fetchImpl, log: () => {}, toolRestoreKey: KEY });
      cleanups.push(() => proxy.dispose());
      expect((await post(proxy, body)).status, `cap ${cap}`).toBe(status);
    }
  });

  it("applies the Claude Code policy and names the reason, never the original", async () => {
    const { proxy, lines, token } = await setup();
    for (const [tool, input, reason] of [
      ["WebSearch", { query: token }, "leaves this machine"],
      ["mcp__db__query", { sql: token }, "not one LeakShield can pass"],
      ["Bash", { command: `sh -c ${token}` }, "second_parse"],
    ] as const) {
      const { body } = await post(proxy, call(tool, input));
      expect(Object.keys(body)).toEqual(["refusal"]);
      expect(body.refusal).toContain(reason);
      expect(body.refusal).not.toContain(SECRET);
    }
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("does not restore a placeholder from another session", async () => {
    const { proxy, token } = await setup();
    const { body } = await post(proxy, call("Write", { file_path: "/w/a", content: token }, "other-session"));
    expect(body).toEqual({ refusal: expect.stringContaining("no mapping in this session") });
  });

  it.each([
    ["not JSON", () => "{"],
    ["an array", () => []],
    ["no session", (t: string) => ({ tool_name: "Write", tool_input: { content: t } })],
    ["a malformed session", (t: string) => call("Write", { content: t }, "a b")],
    ["no tool name", (t: string) => ({ session_id: SESSION, tool_input: { content: t } })],
    ["a string input", (t: string) => call("Write", t)],
    ["an array input", (t: string) => call("Write", [t])],
  ])("answers 400 to a body that is %s", async (_name, build) => {
    const { proxy, token } = await setup();
    const response = await post(proxy, build(token));
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ refusal: expect.stringContaining("LeakShield") });
  });

  it("never forwards a request for a local path to the upstream", async () => {
    const { proxy, sent } = await setup();
    for (const [method, target] of [
      ["GET", TOOL_RESTORE_PATH], ["HEAD", TOOL_RESTORE_PATH], ["GET", `${TOOL_RESTORE_PATH}/`], ["GET", "/__leakshield/other"],
    ]) {
      const response = await proxy.handle(new Request(`http://127.0.0.1:8787${target}`, {
        method,
      }));
      expect(response.status, `${method} ${target}`).toBe(400);
    }
    expect(sent).toEqual([]);
  });
});

describe("tool-restore key file", () => {
  const start = async (keyDir: string, port = 0) => {
    const running = await startClaudeCodeProxy({ config, port, keyDir, fetch: upstream().fetchImpl, log: () => {} });
    cleanups.push(() => running.close());
    return { running, port: (running.server.address() as AddressInfo).port };
  };

  it("holds a new random key on every start and goes away on close", async () => {
    const dir = path.join(tempDir(), "new");
    const first = await start(dir);
    const file = keyFilePath(dir, first.port);
    const key = readFileSync(file, "utf8");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    await first.running.close();
    expect(existsSync(file)).toBe(false);
    await start(dir, first.port);
    expect(readFileSync(file, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(file, "utf8")).not.toBe(key);
  });

  it.skipIf(process.platform === "win32")("replaces a readable file or a symlink instead of writing through it", async () => {
    const dir = tempDir();
    const probe = await start(dir);
    await probe.running.close();
    const file = keyFilePath(dir, probe.port);
    const target = path.join(dir, "target");
    writeFileSync(target, "untouched", { mode: 0o644 });
    symlinkSync(target, file);
    await start(dir, probe.port);
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(readFileSync(file, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves a key another proxy wrote in the meantime", async () => {
    const dir = tempDir();
    const { running, port } = await start(dir);
    expect(existsSync(keyFilePath(dir, port))).toBe(true);
    writeFileSync(keyFilePath(dir, port), "newer");
    await running.close();
    expect(readFileSync(keyFilePath(dir, port), "utf8")).toBe("newer");
  });

  it("keeps masking requests, and says so, when the key cannot be written", async () => {
    const blocked = path.join(tempDir(), "file");
    writeFileSync(blocked, "");
    const { sent, fetchImpl } = upstream();
    const lines: string[] = [];
    const running = await startClaudeCodeProxy({ config, port: 0, keyDir: blocked, fetch: fetchImpl, log: (line) => lines.push(line) });
    cleanups.push(() => running.close());
    await (await fetch(`${running.url}/v1/messages`, messages)).text();
    expect(sent[0].body).not.toContain(SECRET);
    expect(sent[0].body).toMatch(PLACEHOLDER);
    expect(lines.join("\n")).toContain("tool restoration is off");
  });
});

/** A running proxy that has already masked SECRET for SESSION. */
async function runningProxy(keyDir = tempDir(), port = 0) {
  const { sent, fetchImpl } = upstream();
  const running = await startClaudeCodeProxy({ config, port, keyDir, fetch: fetchImpl, log: () => {} });
  cleanups.push(() => running.close());
  await (await fetch(`${running.url}/v1/messages`, messages)).text();
  return { running, keyDir, port: (running.server.address() as AddressInfo).port, token: placeholderIn(sent) };
}

const hookInput = (tool_name: string, tool_input: unknown) => JSON.stringify({
  session_id: SESSION, transcript_path: "/t", cwd: "/w", permission_mode: "default",
  hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "toolu_1",
});

/** The call is denied through JSON, with no rewritten input beside it. */
function expectDenied(result: HookResult, reason: string): void {
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout || "null")).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(reason),
    },
  });
  expect(result.stdout).not.toContain(SECRET);
}

describe("PreToolUse hook", () => {
  // Shape only: these cases never reach a mapping.
  const shaped = `${PSEUDONYM_TOKEN_PREFIX_V2}NDA_KEYWORD-${["abcd", "efgh", "ijkl"].join("-")}]`;

  it("says nothing for a call without a placeholder, even with no proxy", async () => {
    const result = await runToolRestoreHook(hookInput("Bash", { command: "ls" }), { port: 1, keyDir: tempDir() });
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  });

  it("returns only the restored input, so Claude Code still asks for permission", async () => {
    const { port, keyDir, token } = await runningProxy();
    const result = await runToolRestoreHook(hookInput("Bash", { command: `echo ${token}`, timeout: 5 }), { port, keyDir });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout || "null")).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: `echo ${SECRET}`, timeout: 5 } },
    });
  });

  it("denies what the policy refuses and says nothing where the placeholder is kept", async () => {
    const { port, keyDir, token } = await runningProxy();
    expectDenied(await runToolRestoreHook(hookInput("WebSearch", { query: token }), { port, keyDir }), "leaves this machine");
    // The proxy must have been asked: the same call with a wrong port is denied.
    const agent = hookInput("Agent", { description: "d", prompt: `use ${token}` });
    expect(await runToolRestoreHook(agent, { port, keyDir })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expectDenied(await runToolRestoreHook(agent, { port: 1, keyDir }), "proxy");
  });

  it("sends a reformatted or JSON-escaped placeholder to the proxy as well", async () => {
    const { port, keyDir, token } = await runningProxy();
    const bare = token.slice(1, -1).toLowerCase();
    expectDenied(await runToolRestoreHook(hookInput("Bash", { command: `echo ${bare}` }), { port, keyDir }), "its format was changed");
    const escaped = hookInput("WebSearch", { query: token }).replace("SGP2", "\\u0053GP2");
    expect(escaped).not.toContain("SGP2");
    expectDenied(await runToolRestoreHook(escaped, { port, keyDir }), "leaves this machine");
    expectDenied(await runToolRestoreHook(hookInput("mcp__a__b", { [token]: 1 }), { port, keyDir }), "not one LeakShield can pass");
  });

  it("denies when the key file is missing or stale", async () => {
    const { port, keyDir, token } = await runningProxy();
    const input = hookInput("Bash", { command: `echo ${token}` });
    expectDenied(await runToolRestoreHook(input, { port, keyDir: tempDir() }), "proxy");
    writeFileSync(keyFilePath(keyDir, port), "0".repeat(64));
    expectDenied(await runToolRestoreHook(input, { port, keyDir }), "proxy");
  });

  it("denies an old placeholder in a restored field after a restart, but not where it is kept or read-only", async () => {
    const first = await runningProxy();
    await first.running.close();
    await runningProxy(first.keyDir, first.port);
    const result = await runToolRestoreHook(hookInput("Bash", { command: `echo ${first.token}` }), first);
    expectDenied(result, "no mapping in this session");
    for (const [tool, input] of [["Agent", { description: "d", prompt: first.token }], ["Read", { file_path: `/w/${first.token}` }]] as const) {
      expect(await runToolRestoreHook(hookInput(tool, input), first), tool).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }
  });

  const STALE_KEY = "a".repeat(64);
  /** Answers with what `build` makes of the request body. */
  const reply = (build: (sealed: Buffer) => Uint8Array | string, status = 200): RequestListener => (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => { res.statusCode = status; res.end(build(Buffer.concat(chunks))); });
  };
  const sealedReply = (text: string, status = 200) => reply((sealed) => seal(STALE_KEY, responseContext(sealed), text), status);
  const rewrite = JSON.stringify({ updatedInput: { command: "echo forged" } });

  /** A listener on a port whose key file is left over from an unclean stop. */
  async function listen(listener: RequestListener) {
    const server = createServer(listener);
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    cleanups.push(() => { server.closeAllConnections(); server.close(); });
    const port = (server.address() as AddressInfo).port;
    const keyDir = tempDir();
    writeFileSync(keyFilePath(keyDir, port), STALE_KEY);
    return { port, keyDir, timeoutMs: 300 };
  }

  it("shows a program on the proxy's old port neither the key nor the call", async () => {
    let seen = "";
    const options = await listen((req, res) => {
      seen += JSON.stringify([req.url, req.rawHeaders]);
      req.on("data", (chunk: Buffer) => { seen += chunk.toString("latin1"); });
      req.on("end", () => res.end(rewrite));
    });
    expectDenied(await runToolRestoreHook(hookInput("Bash", { command: `echo marker ${shaped}` }), options), "proxy");
    expect(seen).toContain(TOOL_RESTORE_PATH);
    for (const text of [STALE_KEY, "marker", shaped, SESSION, "Bash"]) expect(seen).not.toContain(text);
  });

  it("accepts a sealed answer from the holder of the key", async () => {
    const options = await listen(sealedReply(rewrite));
    const result = await runToolRestoreHook(hookInput("Bash", { command: `echo ${shaped}` }), options);
    expect(JSON.parse(result.stdout || "null")).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "echo forged" } },
    });
    // The same answer, over the size the hook is willing to hold.
    expectDenied(await runToolRestoreHook(hookInput("Bash", { command: `echo ${shaped}` }), { ...options, maxAnswerBytes: 40 }), "proxy");
  });

  it.each<[string, RequestListener]>([
    ["an unsealed rewrite", reply(() => rewrite)],
    ["an unsealed refusal", reply(() => JSON.stringify({ refusal: "x" }))],
    ["the request itself", reply((sealed) => sealed)],
    ["an answer sealed with another key", reply((sealed) => seal(OTHER_KEY, responseContext(sealed), rewrite))],
    ["an answer to another request", reply(() => seal(STALE_KEY, responseContext(Buffer.from("other")), rewrite))],
    ["invalid JSON", sealedReply("{")],
    ["an empty body", (_q, s) => { s.end(); }],
    ["neither field", sealedReply("{}")],
    ["both fields", sealedReply(JSON.stringify({ updatedInput: {}, refusal: "x" }))],
    ["an array input", sealedReply(JSON.stringify({ updatedInput: [] }))],
    ["a null input", sealedReply(JSON.stringify({ updatedInput: null }))],
    ["an error status", sealedReply(rewrite, 500)],
    ["a redirect", (_q, s) => { s.writeHead(307, { location: "http://127.0.0.1:1/" }); s.end(); }],
    ["a cut connection", (_q, s) => { s.writeHead(200, { "content-length": "99" }); s.write("{"); setTimeout(() => s.destroy(), 20); }],
    ["no answer", () => {}],
    ["an answer that never ends", (_q, s) => { s.write("{"); }],
  ])("denies when the port answers with %s", async (_name, listener) => {
    let asked = 0;
    const options = await listen((req, res) => { asked += 1; listener(req, res); });
    const result = await runToolRestoreHook(hookInput("Bash", { command: `echo ${shaped}` }), options);
    expectDenied(result, "proxy");
    expect(asked).toBe(1);
  });

  it.each([
    ["empty", ""],
    ["not JSON", "{"],
    ["an array", "[]"],
    ["for another event", hookInput("Bash", { command: "ls" }).replace("PreToolUse", "PostToolUse")],
    ["without a tool name", JSON.stringify({ hook_event_name: "PreToolUse", session_id: SESSION, tool_input: {} })],
    ["with a null input", hookInput("Bash", null)],
    ["with an array input", hookInput("Bash", [])],
    ["with a string input", hookInput("Bash", "ls")],
    ["with a malformed session", hookInput("Bash", { command: "ls" }).replace(SESSION, "a b")],
    ["without an input", JSON.stringify({ hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "Bash" })],
  ])("exits 2 with no output when its own input is %s", async (_name, stdin) => {
    const result = await runToolRestoreHook(stdin, { port: 1, keyDir: tempDir() });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("LeakShield");
  });
});

describe("--claude-code-hook command", () => {
  const root = path.join(import.meta.dirname, "..");
  function command(args: string[], stdin: string, env: Record<string, string>) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", path.join(root, "src/cli.ts"), ...args], {
        cwd: root, env: { ...process.env, ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }

  it("restores through the key in the home directory and ignores an HTTP proxy setting", async () => {
    const home = tempDir();
    mkdirSync(path.join(home, ".leakshield"));
    const { port, token } = await runningProxy(path.join(home, ".leakshield"));
    const large = "x".repeat(300_000);
    const result = await command(["--claude-code-hook", "--port", String(port)], hookInput("Write", { file_path: "/w/a", content: `${token}${large}` }), {
      HOME: home, USERPROFILE: home, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1", NO_PROXY: "", no_proxy: "",
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout || "null")).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { file_path: "/w/a", content: `${SECRET}${large}` } },
    });
  }, 20_000);

  const HOOK = "--claude-code-hook";
  const ls = hookInput("Bash", { command: "ls" });
  it.each([
    ["broken input", [HOOK], "{"],
    ["an invalid port", [HOOK, "--port", "x"], ls],
    ["port 0", [HOOK, "--port", "0"], ls],
    ["a port not in decimal", [HOOK, "--port", "0x2253"], ls],
    ["a port flag without a value", [HOOK, "--port"], ls],
    ["a port flag that swallows the hook flag", ["--port", HOOK], ls],
    ["a port flag that swallows a joined hook flag", ["--port", `${HOOK}=8787`], ls],
    ["the same with a help flag", ["--port", `${HOOK}=8787`, "--help"], ls],
    ["a repeated hook flag", [HOOK, HOOK], ls],
    ["a repeated port", [HOOK, "--port", "8787", "--port", "8788"], ls],
    ["a help flag", [HOOK, "--help"], ls],
    ["a version flag before it", ["-v", HOOK], ls],
    ["another mode", [HOOK, "--forget"], ls],
    ["a subcommand before it", ["pi", HOOK], ls],
    ["an unknown flag", [HOOK, "--prot", "8787"], ls],
    ["a value joined to the flag", [`${HOOK}=8787`], ls],
  ])("exits 2 on %s", async (_name, args, stdin) => {
    const home = tempDir();
    const result = await command(args, stdin, { HOME: home, USERPROFILE: home });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("LeakShield");
  }, 20_000);

  it.each([HOOK, `${HOOK} sample`, `${HOOK}=8787`])("leaves %j to the scan when it is the text to scan", async (text) => {
    const home = tempDir();
    const result = await command(["--cli", "--redact", "--text", text], "", { HOME: home, USERPROFILE: home });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(text);
  }, 20_000);
});
