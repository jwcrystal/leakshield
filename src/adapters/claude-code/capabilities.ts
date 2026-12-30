/**
 * Claude Code's declared coverage, printed by `leakshield --doctor`.
 *
 * The proxy routes by endpoint, so every Messages request that reaches
 * ANTHROPIC_BASE_URL is masked regardless of why Claude Code sent it. Traffic
 * that never reaches the base URL (Bedrock, Vertex, Foundry, cloud sessions,
 * WebFetch's domain check) has no interception point: that is `outside`, and
 * the doctor warns about it. Tool-argument restoration needs an
 * optional hook, so its row is raised only by a live check of this setup.
 * WebSocket traffic has no transport-level probe, and the background probe
 * could not reach the requests that need a subscription login, so those rows
 * stay `unknown` rather than claiming a coverage or an absence the evidence
 * does not carry.
 */
import type { DoctorCheck } from "../../doctor-report.js";
import type { HostCapabilities } from "../../types/capabilities.js";

export const CLAUDE_CODE_CAPABILITIES: HostCapabilities = {
  host: "claude-code",
  verifiedVersion: "2.1.358",
  interception: "loopback-proxy",
  transports: {
    http: {
      state: "protected",
      mechanism: "core.onHttpRequest / onHttpResponse on POST /v1/messages and /v1/messages/count_tokens",
      evidence: "tests/claude-code-proxy.test.ts",
      note: "Anthropic Messages only. A body on another route is blocked, not forwarded.",
    },
    websocket: {
      state: "unknown",
      mechanism: "no WS traffic has been observed, but no transport-level probe has looked for it",
      note: "The 2026-11-21 record covers one stub-backed HTTP scenario only and leaves interactive mode unverified (#113). Not claimed as not-present without a probe.",
    },
    nonFetch: {
      state: "outside",
      mechanism: "none: Bedrock, Vertex and Foundry, and Claude Code cloud sessions, do not use ANTHROPIC_BASE_URL",
      note: "The host offers no hook on these paths. The doctor warns when a provider or host-managed setting is enabled.",
    },
  },
  surfaces: {
    toolArgs: {
      state: "unknown",
      mechanism: "optional PreToolUse hook (leakshield --claude-code-hook); without it a tool receives the placeholder",
      note: "Optional, so not claimed for every setup (#91). The doctor checks the registration; --doctor claude-code --live checks that it runs.",
    },
    replyDisplay: {
      state: "protected",
      mechanism: "core.onHttpResponse restores assistant text in JSON and SSE replies, including a split placeholder",
      evidence: "tests/claude-code-proxy.test.ts",
    },
    background: {
      state: "unknown",
      mechanism: "compaction (manual, auto, reactive), /rename, /recap and subagents were observed masked on /v1/messages",
      note: "The 2026-12-29 record used an API key. Precomputed compaction needs a subscription login; idle compaction, automatic titles and prompt suggestions did not fire (#111).",
    },
  },
  credentials: "separated",
  persistence: "none",
  residuals: [
    "transports.nonFetch: Bedrock, Vertex, Foundry and Claude Code cloud sessions bypass the base URL entirely.",
    "transports.http: WebFetch's domain check sends the hostname, without the path, straight to api.anthropic.com; set skipWebFetchPreflight to turn it off.",
    "surfaces.replyDisplay: after a proxy restart, assistant history is masked under new placeholders and old ones can no longer be restored.",
  ],
};

/** The declaration for this setup: a passed live check covers the tool row. */
export function claudeCodeCapabilities(checks: readonly DoctorCheck[]): HostCapabilities {
  if (!checks.some((check) => check.id === "claude-code-tool-hook" && check.state === "ok")) return CLAUDE_CODE_CAPABILITIES;
  return {
    ...CLAUDE_CODE_CAPABILITIES,
    surfaces: {
      ...CLAUDE_CODE_CAPABILITIES.surfaces,
      toolArgs: {
        state: "protected",
        mechanism: "PreToolUse hook (leakshield --claude-code-hook), checked live in this run with one call to each tool named in the hook check",
        evidence: "docs/evidence/2026-12-30-claude-code-tool-hook-e2e.md",
        note: "Covers the tools named in the hook check; for others the doctor only knows the entry in the settings files. Only the listed local fields are restored. Prompt fields of Agent, Skill and WebFetch keep the placeholder; the rules refuse every other field or tool that holds one, but this run did not call the configured MCP servers. Another PreToolUse hook that rewrites the same call can undo the restoration.",
      },
    },
  };
}
