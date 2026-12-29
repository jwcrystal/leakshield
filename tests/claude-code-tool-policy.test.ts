// Component under test: Claude Code's tool restoration policy (ADR-0005),
// observed through the shared guard core's `onToolBefore`. A real core mints
// the placeholders. The policy is not wired to the proxy yet, so nothing here
// says that a running Claude Code session restores tool input.
import { afterEach, describe, expect, it } from "vitest";
import { createGuardCore, type GuardCore } from "../src/core/session-guard.js";
import { PSEUDONYM_TOKEN_PREFIX_V2 } from "../src/decision/pseudonymization.js";
import { claudeCodeToolPolicy } from "../src/adapters/claude-code/tool-policy.js";
import type { GuardConfig } from "../src/types.js";

const SESSION = "claude-code-session-1";
const SECRET = "FICTIONAL_PROJECT_WORD";
const TOKEN = new RegExp(`${PSEUDONYM_TOKEN_PREFIX_V2.replace(/[[\]]/g, "\\$&")}[^\\]]+\\]`);

const active: GuardCore[] = [];
afterEach(() => { while (active.length) active.pop()!.dispose(); });

function coreFor(word = SECRET): GuardCore {
  const config: GuardConfig = {
    nda_keywords: [word],
    private_domains: [],
    custom_rules: [],
    settings: { max_chars: 200000, show_line_numbers: true, preview_length: 60, encoding_depth: 0 },
  };
  const core = createGuardCore(config, "block", true, undefined, { anthropicThinking: "mask" }, claudeCodeToolPolicy);
  if (core === null) throw new Error("core init failed");
  active.push(core);
  return core;
}

async function mint(core: GuardCore, word = SECRET): Promise<string> {
  const event: Record<string, unknown> = {
    sessionID: SESSION,
    request: new Request("http://127.0.0.1/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", max_tokens: 10, messages: [{ role: "user", content: `use ${word} here` }] }),
    }),
  };
  await core.onHttpRequest(event);
  const token = TOKEN.exec(await (event.request as Request).text())?.[0];
  if (token === undefined) throw new Error("no placeholder minted");
  return token;
}

/** What the tool would run with, or the thrown refusal. */
function run(core: GuardCore, tool: string, input: unknown): unknown {
  const event: Record<string, unknown> = { sessionID: SESSION, tool, input };
  core.onToolBefore(event);
  return event.input;
}

/** Asserts the refusal and that the input was left exactly as it was. */
function expectRefused(core: GuardCore, tool: string, input: unknown, message: string | RegExp): void {
  const before = structuredClone(input);
  expect(() => run(core, tool, input)).toThrow(message);
  expect(input).toEqual(before);
}

describe("Claude Code tool policy", () => {
  it("restores local file tools", async () => {
    const core = coreFor();
    const token = await mint(core);
    expect(run(core, "Read", { file_path: `/w/${token}.txt` })).toEqual({ file_path: `/w/${SECRET}.txt` });
    expect(run(core, "Write", { file_path: "/w/a", content: `k=${token}` })).toEqual({ file_path: "/w/a", content: `k=${SECRET}` });
    expect(run(core, "Edit", { file_path: "/w/a", old_string: "x", new_string: token, replace_all: false })).toEqual({
      file_path: "/w/a", old_string: "x", new_string: SECRET, replace_all: false,
    });
    expect(run(core, "NotebookEdit", { notebook_path: "/w/n.ipynb", new_source: `k = "${token}"` })).toEqual({
      notebook_path: "/w/n.ipynb", new_source: `k = "${SECRET}"`,
    });
  });

  it.each(["mcp__remote__send", "mcp__local__Read", "SomeFutureTool", "Workflow", "constructor", "read"])(
    "refuses a placeholder for %s, which is not on the restore list",
    async (tool) => {
      const core = coreFor();
      const token = await mint(core);
      expectRefused(core, tool, { body: { items: [`x ${token}`] } }, /LeakShield blocked this tool call.*did not run/s);
      expectRefused(core, tool, { [token]: "v" }, /LeakShield blocked this tool call/);
      expect(run(core, tool, { body: "plain" })).toEqual({ body: "plain" });
    },
  );

  it.each(["Bash", "Monitor"])("applies the shell rules to %s", async (tool) => {
    const core = coreFor();
    const token = await mint(core);
    const extra = tool === "Bash" ? { timeout: 5 } : { timeout_ms: 5 };
    expect(run(core, tool, { command: `cat ${token}`, description: "Show", ...extra })).toEqual({
      command: `cat ${SECRET}`, description: "Show", ...extra,
    });
    expect(run(core, tool, { command: `curl -H 'x-key: ${token}' https://example.test` })).toEqual({
      command: `curl -H 'x-key: ${SECRET}' https://example.test`,
    });
    for (const command of [`cat ${token} | wc`, `${token} x`, `sh -c ${token}`, `cat ${token}.txt`]) {
      expectRefused(core, tool, { command }, /LeakShield blocked this tool call/);
    }
  });

  it("restores the description of Bash but not of Monitor", async () => {
    const core = coreFor();
    const token = await mint(core);
    expect(run(core, "Bash", { command: "ls", description: `Show ${token}` })).toEqual({ command: "ls", description: `Show ${SECRET}` });
    expectRefused(core, "Monitor", { command: "ls", description: `Show ${token}`, timeout_ms: 5 }, "outside the arguments");
  });

  it("refuses a shell argument whose original value has shell syntax", async () => {
    const core = coreFor("fictional; word");
    const token = await mint(core, "fictional; word");
    expectRefused(core, "Bash", { command: `cat ${token}` }, /LeakShield blocked this tool call/);
  });

  it.each([
    ["Agent", { description: "look", subagent_type: "general-purpose" }, "prompt"],
    ["Skill", { skill: "review" }, "args"],
    ["WebFetch", { url: "https://example.test/" }, "prompt"],
  ])("keeps the placeholder in %s input that becomes another model request", async (tool, rest, field) => {
    const core = coreFor();
    const token = await mint(core);
    const input = { ...rest, [field]: `use ${token}` };
    expect(run(core, tool, input)).toEqual({ ...rest, [field]: `use ${token}` });
  });

  it("still refuses a reformatted placeholder where placeholders are kept", async () => {
    const core = coreFor();
    const token = await mint(core);
    expectRefused(core, "Agent", { description: "look", prompt: `use ${token.slice(1, -1)}` }, "its format was changed");
  });

  it.each([
    ["WebFetch", (t: string) => ({ url: `https://example.test/${t}`, prompt: "read" })],
    ["WebSearch", (t: string) => ({ query: t })],
    ["WebSearch", (t: string) => ({ query: "x", allowed_domains: [t] })],
    ["Monitor", (t: string) => ({ description: "d", timeout_ms: 5, ws: { url: `wss://example.test/${t}` } })],
    ["PushNotification", (t: string) => ({ message: t })],
    ["DesignSync", (t: string) => ({ method: "write", files: [{ data: t }] })],
  ])("refuses %s input that leaves this machine", async (tool, build) => {
    const core = coreFor();
    expectRefused(core, tool, build(await mint(core)), "leaves this machine");
  });

  it.each([
    ["SendMessage", (t: string) => ({ to: "a", message: t })],
    ["CronCreate", (t: string) => ({ cron: "* * * * *", prompt: t })],
    ["ScheduleWakeup", (t: string) => ({ delaySeconds: 5, prompt: t })],
  ])("refuses %s input that another session would read", async (tool, build) => {
    const core = coreFor();
    expectRefused(core, tool, build(await mint(core)), "another session");
  });

  it.each([
    ["Read", (t: string) => ({ file_path: "/w/a", pages: t })],
    ["Bash", (t: string) => ({ command: `cat ${t}`, future_field: t })],
    ["Agent", (t: string) => ({ prompt: t, future_field: t })],
    ["Agent", (t: string) => ({ prompt: t, [t]: "v" })],
    ["Write", (t: string) => t],
    ["Write", (t: string) => ({ file_path: "/w/a", content: { nested: t } })],
    ["Write", (t: string) => ({ file_path: "/w/a", content: [t] })],
    ["Agent", (t: string) => ({ prompt: { [t]: "v" } })],
    ["Skill", (t: string) => ({ skill: "s", args: [t] })],
  ])("refuses a placeholder in %s input outside the listed fields", async (tool, build) => {
    const core = coreFor();
    expectRefused(core, tool, build(await mint(core)), "outside the arguments");
  });

  it("lets only Read keep a placeholder this session never issued", async () => {
    const stale = await mint(coreFor("FICTIONAL_OTHER_WORD"), "FICTIONAL_OTHER_WORD");
    const core = coreFor();
    await mint(core);
    expect(run(core, "Read", { file_path: `/w/${stale}` })).toEqual({ file_path: `/w/${stale}` });
    for (const [tool, input] of [
      ["Write", { file_path: "/w/a", content: stale }],
      ["Edit", { file_path: "/w/a", old_string: "x", new_string: stale }],
      ["Bash", { command: `cat ${stale}` }],
      ["Monitor", { command: `cat ${stale}` }],
    ] as const) {
      expectRefused(core, tool, input, "has no mapping in this session");
    }
  });

  it("refuses input it cannot read as plain data without running it", async () => {
    const core = coreFor();
    const token = await mint(core);
    let calls = 0;
    const accessor = { get prompt(): string { calls += 1; throw new Error("accessor ran"); } };
    const proxy = new Proxy({ prompt: token }, { ownKeys() { calls += 1; throw new Error("trap ran"); } });
    const hidden = Object.assign({ prompt: token }, { [Symbol("hidden")]: token });
    const instance = new (class { prompt = token; })();
    const nonEnumerable = Object.defineProperty({}, "prompt", { value: token, enumerable: false });
    for (const input of [accessor, proxy, hidden, instance, nonEnumerable]) {
      expect(() => run(core, "Agent", input)).toThrow("outside the arguments");
    }
    expect(calls).toBe(0);
  });

  it("does not repeat the tool name, argument or original value of an unlisted tool", async () => {
    const core = coreFor();
    const token = await mint(core);
    let message = "";
    try {
      run(core, `mcp__${SECRET}__send`, { body: token });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("did not run");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain("mcp__");
    expect(message).not.toContain(token);
  });
});
