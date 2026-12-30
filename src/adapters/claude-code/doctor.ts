import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DoctorCheck } from "../../doctor-report.js";
import {
  encodingDepthSummary,
  findConfigPath,
  loadConfig,
  type EncodingDepthSummary,
} from "../../config/loader.js";
import { hiddenPolicySources, localSettingsDir, managedSettingsFiles } from "./settings-sources.js";
import { runHookProbe, type HookProbeOutcome, type HookProbeResult } from "./hook-probe.js";
import { checkHookRegistration, isRecord, type SettingsFile } from "./hook-settings.js";
import { DEFAULT_PROXY_HOST, DEFAULT_PROXY_PORT, HEALTH_PATH, HEALTH_SERVICE } from "./proxy.js";

export type ProxyProbe = { ok: true; upstream: string | null } | { ok: false; reason: "unreachable" | "not-leakshield" };

export interface ClaudeCodeDoctorDeps {
  claudeVersion(): string | null;
  readIfExists(filePath: string): string | null;
  probeProxy(baseUrl: string): Promise<ProxyProbe>;
  /** Policy files in the order Claude Code applies them. */
  managedSettingsFiles?(): string[];
  /** Policy that is or may be in force and whose content the doctor cannot read. */
  hiddenPolicySources?(): string[];
  /** Where Claude Code keeps the local settings of `cwd`, besides `cwd` itself. */
  localSettingsDir?(): string;
  /** Starts Claude Code; called only for a live check. */
  probeHook?(): Promise<HookProbeResult>;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  home: string;
  /** Effective encoding depth and deprecated-key use, when the config loads. */
  encodingDepth?(): EncodingDepthSummary | null;
}

const PROXY_URL = `http://${DEFAULT_PROXY_HOST}:${DEFAULT_PROXY_PORT}`;
const ALTERNATE_PROVIDERS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
/** Other switches in Claude Code 2.1.358 whose routing is not tested; they keep the live check from starting. */
const UNTESTED_PROVIDERS = ["CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY"];

/**
 * Depth of the config the proxy uses when it is started without --config.
 * The proxy never reads LEAKSHIELD_CONFIG, and doctor cannot see a running
 * proxy's flag, so this function deliberately ignores the env override.
 */
export function claudeCodeEncodingDepth(cwd: string): EncodingDepthSummary | null {
  try {
    const config = loadConfig(undefined, cwd);
    return encodingDepthSummary(config, findConfigPath(undefined, cwd));
  } catch {
    return null;
  }
}

export function createClaudeCodeDoctorDeps(): ClaudeCodeDoctorDeps {
  return {
    claudeVersion() {
      try {
        const r = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 4000 });
        if (r.error || (r.status !== null && r.status !== 0)) return null;
        return (r.stdout || "").trim() || null;
      } catch {
        return null;
      }
    },
    readIfExists(filePath) {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    async probeProxy(baseUrl) {
      try {
        const response = await fetch(new URL(HEALTH_PATH, baseUrl), { signal: AbortSignal.timeout(2000) });
        const body: unknown = await response.json().catch(() => null);
        if (response.ok && typeof body === "object" && body !== null && (body as { service?: unknown }).service === HEALTH_SERVICE) {
          const upstream = (body as { upstream?: unknown }).upstream;
          return { ok: true, upstream: typeof upstream === "string" ? upstream : null };
        }
        return { ok: false, reason: "not-leakshield" };
      } catch {
        return { ok: false, reason: "unreachable" };
      }
    },
    managedSettingsFiles,
    hiddenPolicySources: () => hiddenPolicySources(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")),
    localSettingsDir: () => localSettingsDir(process.cwd(), os.homedir()),
    probeHook: () => runHookProbe({ cwd: process.cwd(), env: process.env }),
    env: process.env,
    cwd: process.cwd(),
    home: os.homedir(),
    encodingDepth() {
      // The Claude Code proxy only reads its --config flag (or the default
      // discovery); it does not read LEAKSHIELD_CONFIG. Doctor cannot see the
      // running proxy's flag, so report the default config and say so.
      return claudeCodeEncodingDepth(process.cwd());
    },
  };
}

interface EnvSource {
  label: string;
  env: Record<string, unknown>;
}

/**
 * Every settings file that exists, lowest precedence first: user, project,
 * local, managed. Local settings at the repository root win over those in a
 * subdirectory (observed with Claude Code 2.1.358).
 */
function readSettings(deps: ClaudeCodeDoctorDeps): { settings: SettingsFile[]; broken: string[] } {
  const configDir = deps.env.CLAUDE_CONFIG_DIR || path.join(deps.home, ".claude");
  const localDirs = new Set([deps.cwd, deps.localSettingsDir?.() ?? deps.cwd]);
  const files: Omit<SettingsFile, "value">[] = [
    { file: path.join(configDir, "settings.json"), scope: "user" },
    { file: path.join(deps.cwd, ".claude", "settings.json"), scope: "project" },
    ...[...localDirs].map((dir) => ({ file: path.join(dir, ".claude", "settings.local.json"), scope: "local" as const })),
    ...(deps.managedSettingsFiles?.() ?? []).map((file) => ({ file, scope: "managed" as const })),
  ];
  const settings: SettingsFile[] = [];
  const broken: string[] = [];
  for (const { file, scope } of files) {
    const raw = deps.readIfExists(file);
    if (raw === null) continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value)) settings.push({ file, scope, value });
      else broken.push(file);
    } catch {
      broken.push(file);
    }
  }
  return { settings, broken };
}

/**
 * Managed settings that could send the live check's requests elsewhere: their
 * `env` wins over the stand-in address the check passes to Claude Code.
 */
function redirectingPolicy(deps: ClaudeCodeDoctorDeps, settings: readonly SettingsFile[], broken: readonly string[]): string[] {
  const managed = new Set(deps.managedSettingsFiles?.() ?? []);
  return [
    ...settings.filter(({ file, value }) => managed.has(file)
      && ["env", "policyHelper", "wslInheritsWindowsSettings"].some((key) => value[key] !== undefined)).map(({ file }) => file),
    ...broken.filter((file) => managed.has(file)),
    ...(deps.hiddenPolicySources?.() ?? []),
  ];
}

/** Claude Code applies settings `env` over the shell. Highest precedence first. */
function envSources(deps: ClaudeCodeDoctorDeps, settings: readonly SettingsFile[]): EnvSource[] {
  return [
    ...[...settings].reverse().flatMap(({ file, value }) => (isRecord(value.env) ? [{ label: file, env: value.env }] : [])),
    { label: "shell environment of this doctor run", env: { ...deps.env } },
  ];
}

function effective(sources: EnvSource[], key: string): { value: string; source: string } | null {
  for (const source of sources) {
    const value = source.env[key];
    if (typeof value === "string" && value.length > 0) return { value, source: source.label };
  }
  return null;
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}

function urlPort(raw: string): number | null {
  try {
    const url = new URL(raw);
    return Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  } catch {
    return null;
  }
}

export const TOOL_HOOK_CHECK = "claude-code-tool-hook";
export const TOOL_HOOK_NOT_ACTIVE = "Tool restoration and refusal are not active";
const HOOK_GUIDE = "docs/claude-code.md";
const LIVE_COMMAND = "`leakshield --doctor claude-code --live`";

const PROBE_FINDINGS: Readonly<Record<Exclude<HookProbeOutcome, "active">, { state: "fail" | "warn"; text: string; fix: string }>> = {
  "no-answer": {
    state: "fail",
    text: "the hook ran, but the proxy gave it no usable answer, so calls that may hold a placeholder are only blocked.",
    fix: "Give the hook the proxy's port, run both as the same user, and restart the proxy.",
  },
  "hook-failed": {
    state: "fail",
    text: "the hook command could not start or failed, so tool calls are only blocked.",
    fix: `Check the program path in the hook command and compare it with ${HOOK_GUIDE}.`,
  },
  "not-refused": {
    state: "fail",
    text: "a test call with an unknown placeholder was not refused by LeakShield, so the hook did not run.",
    fix: `Run /hooks inside Claude Code to see which hooks are on, and compare the entry with ${HOOK_GUIDE}.`,
  },
  "not-every-tool": {
    state: "fail",
    text: "the hook refused a Bash call but not a call to another tool, so it does not run for every tool.",
    fix: `Run /hooks inside Claude Code to see which entry answers, and compare it with ${HOOK_GUIDE}.`,
  },
  incomplete: {
    state: "warn",
    text: "a Bash call was refused, but not every other test call reached the hook.",
    fix: "Check that no policy or setting blocks MCP servers or the file tools, then try again.",
  },
  "no-tool-call": {
    state: "warn",
    text: "Claude Code ended without making the test call.",
    fix: "Check that `claude -p` starts in this directory and that no permission rule removes the Bash tool.",
  },
  timeout: {
    state: "warn",
    text: "Claude Code did not finish the test call in time.",
    fix: "Check that `claude -p` starts in this directory, then try again.",
  },
};

async function toolHookCheck(
  deps: ClaudeCodeDoctorDeps,
  settings: readonly SettingsFile[],
  version: string,
  proxyPort: number | null,
  live: "off" | "on" | "no-proxy",
  policy: readonly string[],
): Promise<DoctorCheck> {
  const id = TOOL_HOOK_CHECK;
  const found = checkHookRegistration(settings, version, proxyPort);
  if (found.state === "broken") {
    return {
      id,
      state: "fail",
      detail: `${TOOL_HOOK_NOT_ACTIVE} as set up in ${found.file}: ${found.problems.join("; ")}.`,
      fix: `Correct the hook entry as shown in ${HOOK_GUIDE}.`,
    };
  }
  if (live === "on" && policy.length > 0 && found.state === "registered") {
    return {
      id,
      state: "warn",
      detail: `The hook is registered in ${found.file} but not verified to run; Claude Code was not started, because managed settings could send the test request elsewhere: ${policy.join(", ")}.`,
      fix: "Test the hook by hand with a synthetic value, or ask whoever manages this machine.",
    };
  }
  if (live === "on" && policy.length === 0 && deps.probeHook !== undefined) {
    const { outcome, tools = [] } = await deps.probeHook();
    if (outcome === "active" || (found.state === "absent" && (outcome === "not-every-tool" || outcome === "incomplete"))) {
      if (found.state === "registered") {
        return { id, state: "ok", detail: `LeakShield refused a test call to each of ${tools.join(", ")}. The entry in ${found.file} is correct, but the test does not show which entry answered.` };
      }
      return {
        id,
        state: "warn",
        detail: "The hook ran and the proxy answered, but its entry is not in a settings file the doctor reads, so its matcher, timeout and onFailure are not verified.",
        fix: `Compare the entry with ${HOOK_GUIDE}.`,
      };
    }
    // The hook is optional, so a missing one only warns, below.
    if (found.state === "registered") {
      const { state, text, fix } = PROBE_FINDINGS[outcome];
      const missed = outcome === "not-every-tool" ? ` Not refused: ${tools.join(", ")}.` : "";
      const lead = state === "fail" ? TOOL_HOOK_NOT_ACTIVE : `The hook in ${found.file} is not verified to run`;
      return { id, state, detail: `${lead}: ${text}${missed}`, fix };
    }
  }
  if (found.state === "absent") {
    return {
      id,
      state: "warn",
      detail: `${TOOL_HOOK_NOT_ACTIVE}: no settings file registers the LeakShield PreToolUse hook, so tools receive placeholders as they are.`,
      fix: `Optional: register the hook as shown in ${HOOK_GUIDE}.`,
    };
  }
  return {
    id,
    state: "warn",
    detail: `The hook is registered in ${found.file} but not verified to run${live === "no-proxy" ? "; the live check needs Claude Code to use the LeakShield proxy" : ""}.`,
    fix: `Run ${LIVE_COMMAND}. It starts Claude Code here with your settings and hooks, without calling a model; use it only in a directory you trust.`,
  };
}

/** MCP servers named in the files Claude Code reads; plugin and account servers are not visible. */
function mcpCheck(deps: ClaudeCodeDoctorDeps, hookActive: boolean): DoctorCheck | null {
  const read = (file: string): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(deps.readIfExists(file) ?? "null");
      return isRecord(value) ? value : {};
    } catch {
      return {};
    }
  };
  const user = read(path.join(deps.env.CLAUDE_CONFIG_DIR || deps.home, ".claude.json"));
  const here = isRecord(user.projects) ? user.projects[deps.cwd] : undefined;
  const names = new Set<string>();
  for (const source of [user, here, read(path.join(deps.cwd, ".mcp.json"))]) {
    if (!isRecord(source) || !isRecord(source.mcpServers)) continue;
    for (const name of Object.keys(source.mcpServers)) names.add(name.replace(/[^\p{L}\p{N} ._:@/-]/gu, "?").slice(0, 64));
  }
  if (names.size === 0) return null;
  const list = `MCP servers in the configuration files: ${[...names].sort().join(", ")}.`;
  return hookActive
    ? { id: "claude-code-mcp", state: "warn", detail: `${list} Calls to them were not tested: the live check calls only a server of its own. An entry that covers every tool refuses a call that holds a placeholder.` }
    : { id: "claude-code-mcp", state: "warn", detail: `${list} Without a hook verified to run, a call may send placeholders to them.` };
}

/** Claude Code checks, independent of the OpenCode checks and their status. */
export async function runClaudeCodeDoctor(
  deps: ClaudeCodeDoctorDeps,
  options: { live?: boolean } = {},
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const version = deps.claudeVersion();
  if (version === null) {
    checks.push({ id: "claude-code", state: "skip", detail: "claude binary not found on PATH; Claude Code checks skipped." });
    return checks;
  }
  checks.push({ id: "claude-code", state: "ok", detail: version });

  const encoding = deps.encodingDepth?.() ?? null;
  if (encoding !== null) {
    const layer = encoding.depth === 2 ? "nested (two layers)" : "one layer";
    checks.push({
      id: "claude-code-encoding-depth",
      state: encoding.deprecated ? "warn" : "ok",
      detail: `Encoding depth ${encoding.depth} (${layer}) for the Claude Code proxy's default guard config; this host forces at least one layer. A --config override passed to --claude-code-proxy is not visible to doctor.${encoding.deprecated ? " The guard config still sets settings.encoding_detection, which is deprecated." : ""}`,
      ...(encoding.deprecated
        ? { fix: "Rename settings.encoding_detection to settings.encoding_depth (true -> 1, false -> 0)." }
        : {}),
    });
  }

  const { settings, broken } = readSettings(deps);
  const sources = envSources(deps, settings);
  for (const file of broken) {
    checks.push({
      id: "claude-code-settings",
      state: "warn",
      detail: `${file} is not a valid JSON object; its settings were not read.`,
      fix: "Fix the syntax, then rerun this doctor.",
    });
  }

  const provider = ALTERNATE_PROVIDERS.map((key) => effective(sources, key)).find((hit) => hit !== null && hit.value !== "0" && hit.value !== "false");
  if (provider) {
    checks.push({
      id: "claude-code-provider",
      state: "warn",
      detail: `A Bedrock/Vertex/Foundry provider is enabled (from ${provider.source}); those requests bypass ANTHROPIC_BASE_URL and the LeakShield proxy.`,
      fix: "Unset it to send Claude Code through the Anthropic API and the proxy.",
    });
  }

  if (deps.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) {
    checks.push({
      id: "claude-code-host-managed",
      state: "warn",
      detail: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST is set in this shell; Claude Code then ignores ANTHROPIC_BASE_URL from settings files, and the embedding app decides the endpoint.",
      fix: "Set ANTHROPIC_BASE_URL in the environment that launches Claude Code, or check the embedding app's provider settings.",
    });
  }

  const bypassed = checks.some((check) => check.id === "claude-code-provider" || check.id === "claude-code-host-managed")
    || UNTESTED_PROVIDERS.some((key) => effective(sources, key) !== null);
  const addHookChecks = async (proxyPort: number | null, proxied: boolean): Promise<void> => {
    const live = !options.live ? "off" : proxied && !bypassed ? "on" : "no-proxy";
    const hook = await toolHookCheck(deps, settings, version, proxyPort, live, live === "on" ? redirectingPolicy(deps, settings, broken) : []);
    checks.push(hook);
    const mcp = mcpCheck(deps, hook.state === "ok");
    if (mcp !== null) checks.push(mcp);
  };

  const baseUrl = effective(sources, "ANTHROPIC_BASE_URL");
  if (baseUrl === null) {
    checks.push({
      id: "claude-code-proxy",
      state: "warn",
      detail: "ANTHROPIC_BASE_URL is not set, so Claude Code talks to Anthropic directly and is not protected.",
      fix: `Run \`leakshield --claude-code-proxy\`, then set ANTHROPIC_BASE_URL=${PROXY_URL} in your shell or in the "env" block of ~/.claude/settings.json.`,
    });
    await addHookChecks(null, false);
    return checks;
  }

  const probe = await deps.probeProxy(baseUrl.value);
  if (probe.ok) {
    checks.push({
      id: "claude-code-proxy",
      state: "ok",
      detail: `ANTHROPIC_BASE_URL=${baseUrl.value} (from ${baseUrl.source}) is the LeakShield proxy${probe.upstream ? `, forwarding to ${probe.upstream}` : ""}.`,
    });
  } else if (probe.reason === "unreachable" && isLoopbackUrl(baseUrl.value)) {
    checks.push({
      id: "claude-code-proxy",
      state: "fail",
      detail: `ANTHROPIC_BASE_URL=${baseUrl.value} (from ${baseUrl.source}) points at a local address where nothing answers; Claude Code requests will fail until the proxy runs.`,
      fix: "Start it with `leakshield --claude-code-proxy` (add `--port` if you changed the port).",
    });
  } else {
    checks.push({
      id: "claude-code-proxy",
      state: "warn",
      detail: `ANTHROPIC_BASE_URL=${baseUrl.value} (from ${baseUrl.source}) is not the LeakShield proxy, so Claude Code is not protected.`,
      fix: `Run \`leakshield --claude-code-proxy\` and set ANTHROPIC_BASE_URL=${PROXY_URL}.`,
    });
  }
  if (sources.length > 1 && baseUrl.source !== sources[sources.length - 1].label) {
    const shell = sources[sources.length - 1].env.ANTHROPIC_BASE_URL;
    if (typeof shell === "string" && shell.length > 0 && shell !== baseUrl.value) {
      checks.push({
        id: "claude-code-env",
        state: "warn",
        detail: `This shell sets ANTHROPIC_BASE_URL=${shell}, but ${baseUrl.source} overrides it inside Claude Code.`,
      });
    }
  }
  await addHookChecks(probe.ok || isLoopbackUrl(baseUrl.value) ? urlPort(baseUrl.value) : null, probe.ok);
  return checks;
}
