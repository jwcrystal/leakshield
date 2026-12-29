#!/usr/bin/env node
/**
 * leakshield — entry point
 * CLI 掃描模式：npx tsx src/cli.ts --cli --text "..."
 * Web 模式：npx tsx src/cli.ts --web
 */

import { initWindowsEncoding } from "./utils/win-encoding.js";
import { runCli } from "./transports/cli.js";
import { runWeb } from "./transports/web.js";
import { HELP_TEXT, isHelpRequest, isVersionRequest } from "./help.js";
import { packageVersion } from "./version.js";

// Re-export for tests and external consumers
export type { GuardConfig, Finding, ScanResult, FindingType, Rule } from "./types.js";
export { BUILTIN_RULES } from "./rules/builtin.js";
export { buildDynamicRules } from "./rules/dynamic.js";
export { redact, getLineCol, getIgnoredLines } from "./scanner/utils.js";
export { scanText } from "./scanner/engine.js";
export type {
  GuardDecision,
  GuardRiskLevel,
  GuardRecommendedAction,
  GuardDecisionFinding,
  GuardDecisionResult,
} from "./decision/model.js";
export { toDecisionResult } from "./decision/model.js";
export { protectText, protectUnknownStrings } from "./decision/ingress.js";
export type { IngressMode, ProtectionAction, ProtectedText, ProtectionOptions } from "./decision/ingress.js";

// Security enhancement exports
export { scanTextWithDecoding } from "./scanner/engine.js";
export type { ScanWithDecodingResult } from "./scanner/encoding.js";
export {
  sanitizeForScanning,
  isLikelyHomographAttack,
  detectSuspiciousUnicode,
} from "./scanner/unicode.js";

// ─── Bootstrap ───────────────────────────────────────────────────────────────

// Ensure UTF-8 console on Windows before any I/O
initWindowsEncoding();

const args = process.argv;
const isCliMode = args.includes("--cli");
const isWebMode = args.includes("--web");
const isDoctorMode = args.some((arg) => arg === "--doctor" || arg.startsWith("--doctor="));
const isForgetMode = args.includes("--forget");
const piIndex = args.indexOf("--pi");
const isPiSubcommand = piIndex === -1 && args[2] === "pi";
const isPiMode = piIndex !== -1 || isPiSubcommand || args.includes("--pi-install");
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index !== -1 && index + 1 < args.length ? args[index + 1] : undefined;
};

if (args.some((arg) => arg.startsWith("--claude-code-hook"))) {
  // First and alone: Claude Code runs the tool when a hook exits 0 with other
  // output, so no other mode may answer in the hook's place.
  const { runClaudeCodeHook } = await import("./adapters/claude-code/hook.js");
  await runClaudeCodeHook(args.slice(2));
} else if (isPiMode) {
  console.error("leakshield: `leakshield pi` was removed. pi now runs directly with the LeakShield extension loaded in-process.");
  console.error("leakshield: add node_modules/leakshield/dist/adapters/pi/extension.js as the first entry of pi settings.extensions, or start pi with -e <path>.");
  console.error("leakshield: check the setup with `leakshield --doctor pi`.");
  process.exitCode = 2;
} else if (isHelpRequest(args)) {
  console.log(HELP_TEXT);
} else if (isVersionRequest(args)) {
  console.log(`leakshield ${packageVersion()}`);
} else if (isForgetMode) {
  // W2/B5: active erasure of persisted mappings. Content-free output.
  const { runForget } = await import("./forget.js");
  const { defaultStorePath } = await import("./decision/mapping-key.js");
  process.exitCode = runForget({
    all: args.includes("--all"),
    session: valueOf("--session"),
    storePath: valueOf("--path") ?? defaultStorePath(),
  });
} else if (args.includes("--claude-code-proxy")) {
  const { runClaudeCodeProxy } = await import("./adapters/claude-code/cli.js");
  process.exitCode = await runClaudeCodeProxy(args);
} else if (isDoctorMode) {
  const { runDoctorCommand } = await import("./doctor-hosts.js");
  process.exitCode = await runDoctorCommand(args);
} else if (isWebMode) {
  const portIdx = args.indexOf("--port");
  const port = portIdx !== -1 ? parseInt(args[portIdx + 1], 10) || 3000 : 3000;
  await runWeb(port);
} else if (isCliMode) {
  await runCli();
} else {
  await runCli();
}
