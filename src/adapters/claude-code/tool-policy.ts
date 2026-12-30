/**
 * Claude Code tool classification for the shared guard core (ADR-0005).
 *
 * Every tool and top-level field that may carry a placeholder is listed here;
 * anything else refuses the call. That covers MCP tools and tools a later
 * Claude Code adds, because LeakShield cannot tell where those send their
 * input. Field names come from the Claude Code 2.1.358 tool schemas.
 *
 * The proxy's tool-restore route applies it; a session uses it only when the
 * PreToolUse hook (hook.ts) is registered.
 */
import { types } from "node:util";
import type { HostToolPolicy, RecordLike } from "../../core/session-guard.js";
import { isShellTool, keyPolicy } from "../../core/tool-restore-policy.js";

/** Refusal of a tool that has no restore rule, which includes every MCP tool. */
export const TOOL_NOT_ELIGIBLE =
  "this tool is not one LeakShield can pass protected values to, and its arguments contain a placeholder.";

/** Tools that run locally, with the fields that may be restored. */
const RESTORED_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["Read", new Set(["file_path"])],
  ["Write", new Set(["file_path", "content"])],
  ["Edit", new Set(["file_path", "old_string", "new_string"])],
  ["NotebookEdit", new Set(["notebook_path", "new_source"])],
  ["Bash", new Set(["command", "description"])],
  ["Monitor", new Set(["command"])],
]);

/** Input that becomes another model request: the placeholder stays as it is. */
const KEPT_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["Agent", new Set(["prompt", "description"])],
  ["Skill", new Set(["args"])],
  ["WebFetch", new Set(["prompt"])],
]);

/** Tools whose input is sent off this machine, for a reason the model can act on. */
const EGRESS_TOOLS = new Set(["WebFetch", "WebSearch", "PushNotification", "DesignSync"]);
/** A placeholder only means something in the session that created it. */
const OTHER_SESSION_TOOLS = new Set(["SendMessage", "CronCreate", "ScheduleWakeup"]);

function refusal(reason: string): Error {
  return new Error(
    `LeakShield blocked this tool call; the tool did not run.\n- Reason: ${reason}\n- Do not ask for or write the real value. If this cannot be done another way, stop and tell the user.`,
  );
}

/**
 * Top-level fields that carry a placeholder, or null when the input is not a
 * plain record of enumerable data properties. Reads descriptors only, so no accessor or
 * proxy trap runs.
 */
function carryingFields(input: unknown, carriesPlaceholder: (value: unknown) => boolean): string[] | null {
  if (input === null || typeof input !== "object" || types.isProxy(input)) return null;
  if (Array.isArray(input) || Object.getOwnPropertySymbols(input).length > 0) return null;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const fields: string[] = [];
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
    if (!("value" in descriptor) || !descriptor.enumerable) return null;
    if (!carriesPlaceholder(key) && !carriesPlaceholder(descriptor.value)) continue;
    fields.push(key);
  }
  return fields;
}

export const claudeCodeToolPolicy: HostToolPolicy = {
  // Claude Code has no tool that re-fires the hook for inner calls (ADR-0003).
  isCodeModeCall: () => false,
  isShellTool,
  classifyField: keyPolicy,
  // An unknown placeholder in a path matches no file; every other tool refuses.
  allowsDegradedRestore: (rawTool) => rawTool === "Read",
  beforeRestore(event: RecordLike, carriesPlaceholder): "restore" | "keep" {
    const tool = typeof event.tool === "string" ? event.tool : "";
    if (OTHER_SESSION_TOOLS.has(tool)) {
      throw refusal(`\`${tool}\` input is read by another session, where this session's placeholders mean nothing.`);
    }
    const carrying = carryingFields(event.input, carriesPlaceholder);
    const kept = KEPT_FIELDS.get(tool);
    const allowed = kept ?? RESTORED_FIELDS.get(tool);
    // Every listed field is a string in Claude Code's schemas; a nested value is not.
    const listed =
      allowed !== undefined &&
      carrying !== null &&
      carrying.length > 0 &&
      carrying.every((key) => allowed.has(key) && typeof (event.input as RecordLike)[key] === "string");
    if (listed) return kept === undefined ? "restore" : "keep";
    if (EGRESS_TOOLS.has(tool) || (tool === "Monitor" && carrying?.includes("ws"))) {
      throw refusal(`\`${tool}\` input leaves this machine, so it cannot hold a protected value.`);
    }
    if (allowed !== undefined) {
      throw refusal(`a placeholder is outside the arguments of \`${tool}\` that may hold one (${[...allowed].join(", ")}).`);
    }
    // The name of an unlisted tool is not repeated: it can hold sensitive text.
    throw refusal(TOOL_NOT_ELIGIBLE);
  },
};
