// Component under test: the doctor's checks of the Claude Code tool hook:
// the settings check (hook-settings.ts), the live check (hook-probe.ts), and
// what the doctor and its verdict make of both. The live check runs here
// against a small stand-in for Claude Code; the real one is driven by
// scripts/e2e/claude-code/tools.mjs.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeCodeCapabilities, CLAUDE_CODE_CAPABILITIES } from "../src/adapters/claude-code/capabilities.js";
import { runClaudeCodeDoctor, type ClaudeCodeDoctorDeps } from "../src/adapters/claude-code/doctor.js";
import { runHookProbe, type HookProbeResult } from "../src/adapters/claude-code/hook-probe.js";
import { startClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { hiddenPolicySources, localSettingsDir, managedSettingsFiles } from "../src/adapters/claude-code/settings-sources.js";
import { claudeCodeVerdict, runDoctorCommand } from "../src/doctor-hosts.js";
import { doctorExitCode, type DoctorReport } from "../src/doctor-report.js";
import { assertCapabilities } from "../src/types/capabilities.js";
import type { GuardConfig } from "../src/types.js";

const HOME = "/home/u";
const CWD = "/work/p";
const MANAGED = "/etc/claude-code/managed-settings.json";
const DROP_IN = "/etc/claude-code/managed-settings.d/10.json";
const user = path.join(HOME, ".claude", "settings.json");
const project = path.join(CWD, ".claude", "settings.json");
const local = path.join(CWD, ".claude", "settings.local.json");

const HOOK = { type: "command", command: "leakshield --claude-code-hook", timeout: 30, onFailure: "block" };
const hooks = (handler: object = HOOK, group: object = { matcher: "*" }) => ({ hooks: { PreToolUse: [{ ...group, hooks: [handler] }] } });

interface Setup {
  files?: Record<string, unknown>;
  version?: string;
  baseUrl?: string;
  proxy?: boolean;
  env?: Record<string, string>;
  probe?: HookProbeResult["outcome"];
  live?: boolean;
  hiddenPolicy?: string[];
  localDir?: string;
}
async function doctor(setup: Setup = {}) {
  let probes = 0;
  const files = Object.fromEntries(Object.entries(setup.files ?? { [user]: hooks() })
    .map(([file, value]) => [file, typeof value === "string" ? value : JSON.stringify(value)]));
  const deps: ClaudeCodeDoctorDeps = {
    claudeVersion: () => setup.version ?? "2.1.358 (Claude Code)",
    readIfExists: (file) => files[file] ?? null,
    probeProxy: async () => (setup.proxy === false ? { ok: false, reason: "unreachable" } : { ok: true, upstream: null }),
    managedSettingsFiles: () => [MANAGED, DROP_IN],
    hiddenPolicySources: () => setup.hiddenPolicy ?? [],
    localSettingsDir: () => setup.localDir ?? CWD,
    probeHook: async () => { probes += 1; return { outcome: setup.probe ?? "active", tools: ["Bash", "Write"] }; },
    env: { ANTHROPIC_BASE_URL: setup.baseUrl ?? "http://127.0.0.1:8787", ...setup.env },
    cwd: CWD,
    home: HOME,
  };
  const checks = await runClaudeCodeDoctor(deps, { live: setup.live ?? false });
  return { checks, hook: checks.find((c) => c.id === "claude-code-tool-hook"), mcp: checks.find((c) => c.id === "claude-code-mcp"), probes: () => probes };
}
const NOT_ACTIVE = "Tool restoration and refusal are not active";

describe("tool hook settings", () => {
  it("says a correct registration is not proof that the hook runs, and starts nothing", async () => {
    const { hook, probes } = await doctor();
    expect(hook?.state).toBe("warn");
    expect(hook?.detail).toContain(user);
    expect(hook?.detail).toContain("not verified");
    expect(hook?.fix).toContain("--live");
    expect(probes()).toBe(0);
  });

  it("warns that nothing is restored or refused without a registration", async () => {
    for (const files of [{}, { [user]: { hooks: { PostToolUse: hooks().hooks.PreToolUse } } }, { [user]: hooks({ ...HOOK, command: "other-hook" }) }]) {
      const { hook } = await doctor({ files });
      expect(hook?.state).toBe("warn");
      expect(hook?.detail).toContain(NOT_ACTIVE);
      expect(hook?.fix).toContain("docs/claude-code.md");
    }
  });

  it.each<[string, object]>([
    ["exec form", { ...HOOK, command: "/n/node", args: ["/x/cli.js", "--claude-code-hook"] }],
    ["a port equal to the proxy's", { ...HOOK, command: "leakshield --claude-code-hook --port 8787" }],
    ["the port first", { ...HOOK, command: "leakshield --port 8787 --claude-code-hook" }],
    ["a quoted path", { ...HOOK, command: "\"/a b/leakshield\" --claude-code-hook" }],
  ])("accepts %s", async (_name, handler) => {
    expect((await doctor({ files: { [user]: hooks(handler) } })).hook?.state).toBe("warn");
    expect((await doctor({ files: { [user]: hooks(handler) }, live: true })).hook?.state).toBe("ok");
  });

  it.each<[string, object]>([["no matcher", {}], ["an empty matcher", { matcher: "" }]])("accepts %s, which matches every tool", async (_name, group) => {
    expect((await doctor({ files: { [user]: hooks(HOOK, group) }, live: true })).hook?.state).toBe("ok");
  });

  it.each<[string, Setup, string]>([
    ["no onFailure", { files: { [user]: hooks({ ...HOOK, onFailure: undefined }) } }, "onFailure"],
    ["onFailure continue", { files: { [user]: hooks({ ...HOOK, onFailure: "continue" }) } }, "onFailure"],
    ["no timeout", { files: { [user]: hooks({ ...HOOK, timeout: undefined }) } }, "timeout"],
    ["a zero timeout", { files: { [user]: hooks({ ...HOOK, timeout: 0 }) } }, "timeout"],
    ["a narrower matcher", { files: { [user]: hooks(HOOK, { matcher: "Bash" }) } }, "matcher"],
    ["an if condition", { files: { [user]: hooks({ ...HOOK, if: "Bash(git *)" }) } }, "\"if\""],
    ["async", { files: { [user]: hooks({ ...HOOK, async: true }) } }, "async"],
    ["asyncRewake", { files: { [user]: hooks({ ...HOOK, asyncRewake: true }) } }, "async"],
    ["another hook type", { files: { [user]: hooks({ ...HOOK, type: "prompt" }) } }, "type"],
    ["shell text after the command", { files: { [user]: hooks({ ...HOOK, command: "leakshield --claude-code-hook || true" }) } }, "nothing after"],
    ["another port than the proxy", { files: { [user]: hooks({ ...HOOK, command: "leakshield --claude-code-hook --port 9000" }) } }, "9000"],
    ["the default port behind a proxy on another", { baseUrl: "http://127.0.0.1:9000" }, "9000"],
    ["disableAllHooks beside it", { files: { [user]: { ...hooks(), disableAllHooks: true } } }, "disableAllHooks"],
    ["disableAllHooks in a more specific file", { files: { [user]: hooks(), [local]: { disableAllHooks: true } } }, "disableAllHooks"],
    ["a user disableAllHooks that only the project sets to false", { files: { [user]: { ...hooks(), disableAllHooks: true }, [project]: { disableAllHooks: false } } }, `disableAllHooks is set in ${user}`],
    ["the same with the hook in the project", { files: { [user]: { disableAllHooks: true }, [project]: { ...hooks(), disableAllHooks: false } } }, `disableAllHooks is set in ${user}`],
    ["a disableAllHooks beside it that is not a Boolean", { files: { [user]: { ...hooks(), disableAllHooks: "false" } } }, "not true or false"],
    ["a null disableAllHooks beside it", { files: { [project]: { ...hooks(), disableAllHooks: null } } }, "not true or false"],
    ["disableAllHooks in managed settings", { files: { [MANAGED]: { ...hooks(), disableAllHooks: true } } }, "disableAllHooks"],
    ["allowManagedHooksOnly", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: true } } }, "allowManagedHooksOnly"],
    ["allowManagedHooksOnly turned on by a later file", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: false }, [DROP_IN]: { allowManagedHooksOnly: true } } }, "allowManagedHooksOnly"],
    ["disableAllHooks in the repository root's local settings", { localDir: "/work", files: { [user]: hooks(), "/work/.claude/settings.local.json": { disableAllHooks: true } } }, "disableAllHooks"],
    ["strictPluginOnlyCustomization", { files: { [user]: hooks(), [DROP_IN]: { strictPluginOnlyCustomization: ["hooks"] } } }, "strictPluginOnlyCustomization"],
    ["a quoted allowManagedHooksOnly", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: "true" } } }, "allowManagedHooksOnly"],
    ["an allowManagedHooksOnly that cannot be read as a Boolean", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: 0 } } }, "allowManagedHooksOnly"],
    ["a later null, which does not remove allowManagedHooksOnly", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: true }, [DROP_IN]: { allowManagedHooksOnly: null } } }, "allowManagedHooksOnly"],
    ["a later null, which does not remove strictPluginOnlyCustomization", { files: { [user]: hooks(), [MANAGED]: { strictPluginOnlyCustomization: ["hooks"] }, [DROP_IN]: { strictPluginOnlyCustomization: null } } }, "strictPluginOnlyCustomization"],
    ["a quoted strictPluginOnlyCustomization, which is not repaired", { files: { [user]: hooks(), [MANAGED]: { strictPluginOnlyCustomization: "false" } } }, "strictPluginOnlyCustomization"],
    ["strictPluginOnlyCustomization lists that add up", { files: { [user]: hooks(), [MANAGED]: { strictPluginOnlyCustomization: ["hooks"] }, [DROP_IN]: { strictPluginOnlyCustomization: ["skills"] } } }, "strictPluginOnlyCustomization"],
    ["a Claude Code without onFailure", { version: "2.1.294 (Claude Code)" }, "2.1.295"],
    ["an unreadable version", { version: "dev" }, "2.1.295"],
  ])("fails on %s and does not start Claude Code", async (_name, setup, reason) => {
    const { hook, checks, probes } = await doctor({ ...setup, live: true });
    expect(hook?.state).toBe("fail");
    expect(hook?.detail).toContain(NOT_ACTIVE);
    expect(hook?.detail).toContain(reason);
    expect(probes()).toBe(0);
    expect(claudeCodeVerdict(checks, CLAUDE_CODE_CAPABILITIES)).toMatchObject({ exit: 1, verdict: "BROKEN" });
  });

  it.each<[string, Setup]>([
    ["a user disableAllHooks that the local file turns back on", { files: { [user]: { ...hooks(), disableAllHooks: true }, [local]: { disableAllHooks: false } } }],
    ["a project disableAllHooks that the local file turns back on", { files: { [user]: hooks(), [project]: { disableAllHooks: true }, [local]: { disableAllHooks: false } } }],
    ["a user disableAllHooks that managed settings turn back on", { files: { [user]: { ...hooks(), disableAllHooks: true }, [MANAGED]: { disableAllHooks: false } } }],
    ["a disableAllHooks of false in the project alone", { files: { [user]: hooks(), [project]: { disableAllHooks: false } } }],
    ["a disableAllHooks in another file that is not a Boolean", { files: { [user]: hooks(), [local]: { disableAllHooks: "true" } } }],
    ["a managed disableAllHooks that is not a Boolean", { files: { [MANAGED]: { ...hooks(), disableAllHooks: "true" } } }],
    ["a managed hook when only the user disables hooks", { files: { [MANAGED]: hooks(), [user]: { disableAllHooks: true } } }],
    ["a managed hook under allowManagedHooksOnly", { files: { [DROP_IN]: hooks(), [MANAGED]: { allowManagedHooksOnly: true } } }],
    ["allowManagedHooksOnly turned off by a later file", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: true }, [DROP_IN]: { allowManagedHooksOnly: false } } }],
    ["a quoted false allowManagedHooksOnly", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: "false" } } }],
    ["managed switches that are only null", { files: { [user]: hooks(), [MANAGED]: { allowManagedHooksOnly: null, strictPluginOnlyCustomization: null } } }],
    ["strictPluginOnlyCustomization turned off", { files: { [user]: hooks(), [MANAGED]: { strictPluginOnlyCustomization: ["hooks"] }, [DROP_IN]: { strictPluginOnlyCustomization: false } } }],
    ["allowManagedHooksOnly where it has no effect", { files: { [user]: { ...hooks(), allowManagedHooksOnly: true } } }],
    ["one correct registration beside a broken one", { files: { [user]: hooks({ ...HOOK, onFailure: undefined }), [project]: hooks() } }],
    ["the first version with onFailure", { version: "2.1.295 (Claude Code)" }],
    ["a later minor version", { version: "2.2.0 (Claude Code)" }],
  ])("accepts %s", async (_name, setup) => {
    expect((await doctor({ ...setup, live: true })).hook?.state).toBe("ok");
  });

  it.each([[{ PreToolUse: "x" }], [{ PreToolUse: [null, { hooks: "x" }, { hooks: [null, 3] }] }], [[]], ["x"]])("survives malformed hooks %j", async (value) => {
    expect((await doctor({ files: { [user]: { hooks: value } } })).hook?.detail).toContain(NOT_ACTIVE);
  });
});

describe("live hook check in the doctor", () => {
  it("reports the hook as working only after the live check", async () => {
    const { hook, checks, probes } = await doctor({ live: true });
    expect(hook?.state).toBe("ok");
    // It names what was tested, and does not credit the entry it found.
    expect(hook?.detail).toContain("Bash, Write");
    expect(hook?.detail).toContain("does not show which entry answered");
    expect(probes()).toBe(1);
    const verdict = claudeCodeVerdict(checks, claudeCodeCapabilities(checks));
    expect(verdict.exit).toBe(0);
    expect(verdict.verdict).not.toContain("surfaces.toolArgs");
    expect(verdict.verdict).not.toContain("not active");
  });

  it.each<[HookProbeResult["outcome"], "fail" | "warn"]>([
    ["no-answer", "fail"], ["hook-failed", "fail"], ["not-refused", "fail"], ["not-every-tool", "fail"], ["incomplete", "warn"], ["no-tool-call", "warn"], ["timeout", "warn"],
  ])("never reports %s as working", async (probe, state) => {
    const { hook, checks } = await doctor({ live: true, probe });
    expect(hook?.state).toBe(state);
    expect(claudeCodeCapabilities(checks).surfaces.toolArgs.state).toBe("unknown");
    if (state === "fail") expect(hook?.detail).toContain(NOT_ACTIVE);
    else expect(hook?.detail).toContain("not verified");
  });

  it("finds a hook its own files do not show, but cannot vouch for its failure settings", async () => {
    const { hook } = await doctor({ files: {}, live: true });
    expect(hook?.state).toBe("warn");
    expect(hook?.detail).toContain("onFailure");
    expect((await doctor({ files: {}, live: true, probe: "not-refused" })).hook?.detail).toContain(NOT_ACTIVE);
  });

  it("does not start Claude Code when requests do not go through the proxy", async () => {
    for (const setup of [{ proxy: false }, { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }, { env: { CLAUDE_CODE_USE_MANTLE: "1" } }, { env: { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" } }]) {
      const { hook, probes } = await doctor({ ...setup, live: true });
      expect(probes()).toBe(0);
      expect(hook?.state).toBe("warn");
      expect(hook?.detail).toContain("not verified");
    }
  });

  it.each<[string, Setup]>([
    ["a policy it cannot read", { hiddenPolicy: ["/c/remote-settings.json"] }],
    ["managed variables", { files: { [user]: hooks(), [MANAGED]: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8787" } } } }],
    ["a managed policy helper", { files: { [user]: hooks(), [DROP_IN]: { policyHelper: { path: "/x" } } } }],
    ["a managed file that is not JSON", { files: { [user]: hooks(), [MANAGED]: "{" } }],
  ])("does not start Claude Code under %s, which could send the test elsewhere", async (_name, setup) => {
    const { hook, checks, probes } = await doctor({ ...setup, live: true });
    expect(probes()).toBe(0);
    expect(hook?.state).toBe("warn");
    expect(hook?.detail).toContain("not verified");
    expect(hook?.detail).toContain("managed");
    expect(claudeCodeCapabilities(checks).surfaces.toolArgs.state).toBe("unknown");
  });

  it("names the missing hook in the verdict instead of a general partial coverage", async () => {
    const missing = await doctor({ files: {} });
    const verdict = claudeCodeVerdict(missing.checks, CLAUDE_CODE_CAPABILITIES);
    expect(verdict.exit).toBe(0);
    expect(verdict.verdict).toMatch(/^PARTIAL — tool restoration and refusal are not active/);
    const unverified = claudeCodeVerdict((await doctor()).checks, CLAUDE_CODE_CAPABILITIES);
    expect(unverified.verdict).toMatch(/^PARTIAL — the tool hook is not verified/);
  });

  it("fails the aggregate run when a registered hook does not work", async () => {
    const base: DoctorReport = { status: "PROTECTED", hostVersion: null, hostGeneration: null, configPath: null, checks: [] };
    const broken = await doctor({ files: { [user]: { ...hooks(), disableAllHooks: true } } });
    expect(doctorExitCode({ ...base, claudeCode: broken.checks })).toBe(1);
    expect(doctorExitCode({ ...base, claudeCode: (await doctor({ files: {} })).checks })).toBe(0);
  });

  it("keeps the declaration valid when the live check raises the tool row", async () => {
    const { checks } = await doctor({ live: true });
    const raised = claudeCodeCapabilities(checks);
    expect(raised.surfaces.toolArgs.state).toBe("protected");
    expect(() => assertCapabilities(raised)).not.toThrow();
    expect(CLAUDE_CODE_CAPABILITIES.surfaces.toolArgs.state).toBe("unknown");
  });

  it("refuses --live for a host that has no live check", async () => {
    expect(await runDoctorCommand(["--doctor", "pi", "--live"])).toBe(2);
    expect(await runDoctorCommand(["--doctor=opencode", "--live"])).toBe(2);
  });
});

describe("local settings location", () => {
  it("uses the repository root, and the main checkout for a worktree", () => {
    const base = mkdtempSync(path.join(tmpdir(), "leakshield-local-"));
    try {
      const repo = path.join(base, "repo");
      const child = path.join(repo, "a", "b");
      mkdirSync(child, { recursive: true });
      expect(localSettingsDir(child, "/home/u")).toBe(child);
      mkdirSync(path.join(repo, ".git", "worktrees", "w"), { recursive: true });
      const root = process.platform === "win32" ? child : repo;
      expect(localSettingsDir(child, "/home/u")).toBe(root);
      expect(localSettingsDir(child, repo)).toBe(child);
      const tree = path.join(base, "w", "sub");
      mkdirSync(tree, { recursive: true });
      writeFileSync(path.join(repo, ".git", "worktrees", "w", "commondir"), "../..\n");
      writeFileSync(path.join(base, "w", ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "w")}\n`);
      expect(localSettingsDir(tree, "/home/u")).toBe(process.platform === "win32" ? tree : repo);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("policy the doctor cannot read", () => {
  it.skipIf(process.platform !== "linux")("reports a server cache and an unreadable policy, and nothing on a clean machine", () => {
    const base = mkdtempSync(path.join(tmpdir(), "leakshield-policy-"));
    try {
      const configDir = path.join(base, "config");
      const dir = path.join(base, "managed");
      mkdirSync(configDir);
      expect(hiddenPolicySources(configDir, dir)).toEqual([]);
      const cache = path.join(configDir, "remote-settings.json");
      writeFileSync(cache, "{}");
      expect(hiddenPolicySources(configDir, dir)).toEqual([cache]);
      rmSync(cache);
      mkdirSync(path.join(dir, "managed-settings.d"), { recursive: true });
      for (const name of ["20-b.json", "10-a.json", ".hidden.json", "x.txt"]) writeFileSync(path.join(dir, "managed-settings.d", name), "{}");
      expect(managedSettingsFiles(dir).map((file) => path.basename(file))).toEqual(["managed-settings.json", "10-a.json", "20-b.json"]);
      expect(hiddenPolicySources(configDir, dir)).toEqual([]);
      // A link that leads nowhere exists but cannot be read, for root as well.
      symlinkSync(path.join(base, "gone"), path.join(dir, "managed-settings.json"));
      expect(hiddenPolicySources(configDir, dir)).toEqual([path.join(dir, "managed-settings.json")]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("MCP servers", () => {
  const files = {
    [user]: hooks(),
    [path.join(HOME, ".claude.json")]: { mcpServers: { zeta: { command: "x", env: { K: "private-value" } } }, projects: { [CWD]: { mcpServers: { "al\u001bpha": {} } }, "/other": { mcpServers: { elsewhere: {} } } } },
    [path.join(CWD, ".mcp.json")]: { mcpServers: { zeta: {}, team: {} } },
  };
  it("lists configured servers by name and says what happens to placeholders", async () => {
    const live = await doctor({ files, live: true });
    // The live check calls a server of its own, not these.
    expect(live.mcp?.state).toBe("warn");
    expect(live.mcp?.detail).toContain("al?pha, team, zeta");
    expect(live.mcp?.detail).toContain("not tested");
    expect(live.mcp?.detail).not.toContain("are refused");
    expect(live.mcp?.detail).not.toMatch(/elsewhere|private-value/);
    const unverified = await doctor({ files });
    expect(unverified.mcp?.state).toBe("warn");
    expect(unverified.mcp?.detail).not.toContain("are refused");
  });
  it("follows CLAUDE_CONFIG_DIR and says nothing without servers", async () => {
    expect((await doctor()).mcp).toBeUndefined();
    const moved = { "/c/settings.json": hooks(), "/c/.claude.json": { mcpServers: { moved: {} } } };
    const result = await doctor({ files: moved, env: { CLAUDE_CONFIG_DIR: "/c" } });
    expect(result.mcp?.detail).toContain("moved");
    expect(result.hook?.detail).toContain("/c/settings.json");
  });
});

// ------------------------------------------------------------- live check
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const config: GuardConfig = {
  nda_keywords: [], private_domains: [], custom_rules: [],
  settings: { max_chars: 200000, show_line_numbers: true, preview_length: 60, encoding_depth: 0 },
};

/** Asks for a completion as Claude Code does, and runs FAKE.hook before the tool. */
const FAKE_CLAUDE = `
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const fake = JSON.parse(process.env.FAKE);
const at = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const settings = JSON.parse(at("--settings"));
writeFileSync(fake.seen, JSON.stringify({ argv: process.argv.slice(2), env: process.env, settings }));
if (fake.mode === "exit") process.exit(3);
if (fake.mode === "hang") { setInterval(() => {}, 1000); await new Promise(() => {}); }
const base = settings.env.ANTHROPIC_BASE_URL;
const messages = [{ role: "user", content: "x" }];
const [server, mcp] = Object.entries(JSON.parse(at("--mcp-config")).mcpServers)[0];
const rpc = async (method, params) => (await (await fetch(mcp.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
await rpc("initialize", { protocolVersion: "2025-06-18" });
const listed = (await rpc("tools/list", {})).tools.map((t) => ({ name: "mcp__" + server + "__" + t.name }));
const tools = [...["Bash", "Read", "Write", "Edit", "NotebookEdit", "Monitor"].filter((n) => n !== fake.without).map((name) => ({ name })), ...(fake.mcp === false ? [] : listed)];
const ask = async (body) => {
  const text = await (await fetch(base + "/v1/messages?beta=true", { method: "POST", body: JSON.stringify(body) })).text();
  if (!body.stream) return JSON.parse(text).content[0];
  const events = text.split("\\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  const block = events.find((e) => e.type === "content_block_start").content_block;
  const input = events.filter((e) => e.delta?.type === "input_json_delta").map((e) => e.delta.partial_json).join("");
  return input ? { ...block, input: JSON.parse(input) } : block;
};
const title = await ask({ messages, stream: false });
if (title.type !== "text") throw new Error("a request without tools got a tool call");
for (;;) {
const call = await ask({ messages, tools, stream: fake.stream });
if (call.type === "text") break;
const hook = fake.hook && new RegExp(fake.matcher ?? "").test(call.name) && spawnSync(fake.hook[0], fake.hook.slice(1), {
  input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s-1", tool_name: call.name, tool_input: call.input }), encoding: "utf8",
});
let content = fake.result ?? "echoed " + JSON.stringify(call.input);
if (hook) content = hook.status === 2 ? hook.stderr : JSON.parse(hook.stdout || "{}").hookSpecificOutput?.permissionDecisionReason ?? "ran";
if (call.name === fake.invalid) content = "File has not been read yet.";
if (call.name === fake.asks) content = "Claude requested permissions to write to x, but you haven't granted it yet.";
messages.push({ role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, is_error: Boolean(hook) || fake.result !== undefined || call.name === fake.invalid || call.name === fake.asks, content: fake.blocks ? [{ type: "text", text: content }] : content }] });
}
`;

describe("live hook check", () => {
  async function run(fake: Record<string, unknown>, timeoutMs = 15_000) {
    const dir = mkdtempSync(path.join(tmpdir(), "leakshield-probe-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, "claude.mjs");
    writeFileSync(script, FAKE_CLAUDE);
    const seen = path.join(dir, "seen.json");
    const { HTTPS_PROXY: _a, HTTP_PROXY: _b, NODE_USE_ENV_PROXY: _c, ...env } = process.env;
    const result = await runHookProbe({
      command: [process.execPath, script], cwd: dir, timeoutMs,
      env: { ...env, HOME: dir, USERPROFILE: dir, ANTHROPIC_API_KEY: "synthetic-user-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:1", FAKE: JSON.stringify({ seen, stream: true, ...fake }), ...(fake.home ? { HOME: fake.home, USERPROFILE: fake.home } as object : {}) },
    });
    const { readFileSync } = await import("node:fs");
    return { result, seen: () => JSON.parse(readFileSync(seen, "utf8")) };
  }
  const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
  const tsx = import.meta.resolve("tsx");
  const hook = (...args: string[]) => [process.execPath, "--import", tsx, cli, "--claude-code-hook", ...args];

  it.each([[true, false], [false, true]])("is active when the running proxy refuses through the hook (stream %s, blocks %s)", async (stream, blocks) => {
    const home = mkdtempSync(path.join(tmpdir(), "leakshield-probe-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(path.join(home, ".leakshield"));
    let upstream = 0;
    const proxy = await startClaudeCodeProxy({
      config, port: 0, keyDir: path.join(home, ".leakshield"), log: () => {},
      fetch: (async () => { upstream += 1; return new Response("{}"); }) as unknown as typeof fetch,
    });
    cleanups.push(() => proxy.close());
    const port = String((proxy.server.address() as AddressInfo).port);
    expect((await run({ hook: hook("--port", port), home, stream, blocks })).result)
      .toEqual({ outcome: "active", tools: ["Bash", "an MCP tool", "Write", "Edit", "NotebookEdit", "Monitor"] });
    // A hook that answers for Bash alone, or an MCP tool that was not offered,
    // does not show that every tool is covered.
    // Neither does a matcher for some tools and every MCP server.
    const outcomeOf = async (fake: object) => (await run({ hook: hook("--port", port), home, stream, ...fake })).result;
    expect(await outcomeOf({ matcher: "^Bash$" })).toEqual({ outcome: "not-every-tool", tools: ["an MCP tool"] });
    expect(await outcomeOf({ matcher: "^(Bash|mcp__.*)$" })).toEqual({ outcome: "not-every-tool", tools: ["Write"] });
    expect(await outcomeOf({ matcher: "^(?!Edit$)" })).toEqual({ outcome: "not-every-tool", tools: ["Edit"] });
    expect(await outcomeOf({ asks: "Write" })).toEqual({ outcome: "not-every-tool", tools: ["Write"] });
    expect((await outcomeOf({ mcp: false })).outcome).toBe("incomplete");
    // Claude Code rejected the call itself, before any hook.
    expect((await outcomeOf({ invalid: "Edit" })).outcome).toBe("incomplete");
    // A tool that is not offered cannot be called, and is not named as tested.
    expect((await outcomeOf({ without: "Monitor" })).tools).not.toContain("Monitor");
    expect(upstream).toBe(0);
  }, 60_000);

  it("tells an unreachable proxy, a failing hook and a missing hook apart", async () => {
    expect((await run({ hook: hook("--port", "1") })).result).toEqual({ outcome: "no-answer" });
    expect((await run({ hook: hook("--port", "x") })).result).toEqual({ outcome: "hook-failed" });
    // Claude Code's own report of a hook program that cannot start (2.1.358).
    expect((await run({ result: "PreToolUse:Bash hook error: [/x/leakshield --claude-code-hook]: failed; blocking because onFailure is \"block\"" })).result).toEqual({ outcome: "hook-failed" });
    expect((await run({})).result).toEqual({ outcome: "not-refused" });
    expect((await run({ result: "This command requires approval" })).result).toEqual({ outcome: "not-refused" });
  }, 30_000);

  it("does not take a run without a tool result for an answer", async () => {
    expect((await run({ mode: "exit" })).result).toEqual({ outcome: "no-tool-call" });
    const start = Date.now();
    expect((await run({ mode: "hang" }, 500)).result).toEqual({ outcome: "timeout" });
    expect(Date.now() - start).toBeLessThan(5000);
  }, 20_000);

  it("reports a claude that cannot be started", async () => {
    expect(await runHookProbe({ command: ["/nonexistent/claude"], cwd: tmpdir(), env: {} })).toEqual({ outcome: "no-tool-call" });
  });

  it("sends Claude Code to itself with a synthetic key, no saved session and no MCP servers", async () => {
    const { seen } = await run({});
    const { argv, env, settings } = seen();
    expect(settings.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(settings.env.ANTHROPIC_BASE_URL).not.toBe("http://127.0.0.1:1");
    expect(env.ANTHROPIC_BASE_URL).toBe(settings.env.ANTHROPIC_BASE_URL);
    expect(JSON.stringify([argv, settings, env.ANTHROPIC_API_KEY])).not.toContain("synthetic-user-key");
    expect(argv).toEqual(expect.arrayContaining(["-p", "--no-session-persistence", "--strict-mcp-config"]));
    expect(settings.disableAllHooks).toBeUndefined();
    // Telemetry can export the whole request to a collector of its own.
    for (const source of [settings.env, env]) {
      expect(source).toMatchObject({ CLAUDE_CODE_ENABLE_TELEMETRY: "0", OTEL_LOGS_EXPORTER: "none", OTEL_TRACES_EXPORTER: "none", OTEL_METRICS_EXPORTER: "none", OTEL_LOG_RAW_API_BODIES: "0", BETA_TRACING_ENDPOINT: "" });
    }
  });
});
