/**
 * What the Claude Code settings files say about the LeakShield tool hook.
 *
 * Files cannot prove that a hook runs: policy delivered by a server or by
 * device management, and hooks from plugins, are not visible here. This check
 * finds the settings that are known to leave the hook out or to let a tool run
 * when the hook fails; hook-probe.ts tells whether it actually fires.
 */
import { HOOK_FLAG, hookPort } from "./hook.js";

/** One settings file. Lists are ordered lowest precedence first: user, project, local, managed. */
export interface SettingsFile {
  file: string;
  scope: "user" | "project" | "local" | "managed";
  value: Record<string, unknown>;
}

export type HookRegistration =
  | { state: "absent" }
  | { state: "broken"; file: string; problems: string[] }
  | { state: "registered"; file: string };

/** First version with `onFailure`; older ones run the tool when a hook fails. */
const MIN_VERSION = [2, 1, 295] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function versionSupported(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) return false;
  for (const [i, min] of MIN_VERSION.entries()) {
    const part = Number(match[i + 1]);
    if (part !== min) return part > min;
  }
  return true;
}

/** The words of the handler; quotes group, and backslashes stay (Windows paths). */
function commandWords(handler: Record<string, unknown>): string[] {
  const command = typeof handler.command === "string" ? handler.command : "";
  if (Array.isArray(handler.args)) return [command, ...handler.args.map(String)];
  return (command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map((word) => word.replace(/["']/g, ""));
}

function handlerProblems(handler: Record<string, unknown>, matcher: unknown, proxyPort: number | null): string[] {
  const problems: string[] = [];
  if (handler.type !== "command") problems.push('its type is not "command"');
  if (matcher !== undefined && matcher !== "" && matcher !== "*" && matcher !== ".*") {
    problems.push('its matcher does not cover every tool (use "*")');
  }
  if (handler.onFailure !== "block") problems.push('onFailure is not "block", so a tool runs when the hook fails');
  if (typeof handler.timeout !== "number" || !(handler.timeout > 0)) problems.push("it has no positive timeout");
  if (handler.if !== undefined) problems.push('it has an "if" condition, so some calls skip it');
  if (handler.async || handler.asyncRewake) problems.push("it is async, so the tool does not wait for it");

  const words = commandWords(handler);
  const start = words.findIndex((word) => word === HOOK_FLAG || word === "--port");
  const port = start === -1 ? null : hookPort(words.slice(start));
  if (port === null) {
    problems.push(`its command must end with ${HOOK_FLAG}, optionally with --port <n>, and nothing after it`);
  } else if (proxyPort !== null && port !== proxyPort) {
    problems.push(`it asks port ${port}, but Claude Code uses the proxy on port ${proxyPort}`);
  }
  return problems;
}

/** Why Claude Code would leave this file's hooks out, or null. */
function disabledBy(files: readonly SettingsFile[], hook: SettingsFile): string | null {
  const managedHook = hook.scope === "managed";
  const own = hook.value.disableAllHooks;
  if (!managedHook && own !== undefined && typeof own !== "boolean") {
    return `disableAllHooks in ${hook.file} is not true or false, so Claude Code ignores the hooks in that file`;
  }
  // The last Boolean wins, except that a project cannot lift the user's true;
  // local and managed settings can (observed with 2.1.358).
  let off: SettingsFile | null = null;
  for (const settings of files) {
    const value = settings.value.disableAllHooks;
    if (value === true) off = settings;
    else if (value === false && !(settings.scope === "project" && off?.scope === "user")) off = null;
  }
  if (off !== null && (off.scope === "managed" || !managedHook)) return `disableAllHooks is set in ${off.file}`;
  if (managedHook) return null;
  // Managed files merge in order: a later value replaces, lists add up, and
  // null changes nothing. A value Claude Code cannot read is the restrictive
  // one; only allowManagedHooksOnly takes a quoted "false" (observed with 2.1.358).
  let only: { file: string; value: unknown } | null = null;
  let strictFile = "";
  let strict: unknown = false;
  for (const { file, scope, value } of files) {
    if (scope !== "managed") continue;
    if (value.allowManagedHooksOnly !== undefined && value.allowManagedHooksOnly !== null) only = { file, value: value.allowManagedHooksOnly };
    const next = value.strictPluginOnlyCustomization;
    if (next === undefined || next === null) continue;
    strict = Array.isArray(next) && Array.isArray(strict) ? [...(strict as unknown[]), ...(next as unknown[])] : next;
    strictFile = file;
  }
  if (only !== null && only.value !== false && only.value !== "false") return `allowManagedHooksOnly is set in ${only.file}`;
  if (strict !== false && !(Array.isArray(strict) && !strict.includes("hooks"))) {
    return `strictPluginOnlyCustomization covers hooks in ${strictFile}`;
  }
  return null;
}

export function checkHookRegistration(
  files: readonly SettingsFile[],
  version: string,
  proxyPort: number | null,
): HookRegistration {
  let broken: HookRegistration | null = null;
  for (const settings of files) {
    const groups = isRecord(settings.value.hooks) ? settings.value.hooks.PreToolUse : undefined;
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
      for (const handler of group.hooks) {
        if (!isRecord(handler) || !JSON.stringify([handler.command, handler.args]).includes(HOOK_FLAG)) continue;
        const problems = handlerProblems(handler, group.matcher, proxyPort);
        const disabled = disabledBy(files, settings);
        if (disabled !== null) problems.unshift(disabled);
        if (!versionSupported(version)) problems.unshift(`Claude Code ${MIN_VERSION.join(".")} or later is needed for onFailure`);
        if (problems.length === 0) return { state: "registered", file: settings.file };
        broken ??= { state: "broken", file: settings.file, problems };
      }
    }
  }
  return broken ?? { state: "absent" };
}
