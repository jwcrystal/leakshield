// ─── CLI help text ───────────────────────────────────────────────────────────

export const HELP_TEXT = `leakshield — scan text for secrets and PII before sending it to AI

Usage:
  leakshield [--cli] [scan options]   Scan text, a file, a directory or stdin
  leakshield --web [--port <n>]       Start the local Web UI (default port 3000)
  leakshield --doctor [host]          Check one host (opencode, claude-code, pi) or all;
                                      use --doctor pi, not pi --doctor
  leakshield --doctor=<host>          Same target, inline form
  leakshield --doctor claude-code --live
                                      Also start Claude Code here, with your settings and
                                      hooks, to check that the tool hook runs (no model call)
  leakshield --claude-code-proxy      Start the local proxy for Claude Code (see below)
  leakshield --claude-code-hook       Claude Code PreToolUse hook: restores tool arguments
                                      through the running proxy (see docs/claude-code.md)
  leakshield --forget --all           Delete all persisted transparent-mode mappings
  leakshield --forget --session <id>  Delete persisted mappings for one session
  leakshield --help                   Show this help

Scan input (stdin is read when none is given):
  --text <text>                  Scan the given text
  --file <path>                  Scan a single file
  --dir <path>                   Scan a directory recursively
  --ext <.ext ...>               With --dir, only scan these extensions
  --stdin                        Read text from stdin
  --allow-outside                Allow --file/--dir paths outside the working directory

Scan options:
  --format json                  JSON output (CI/CD friendly)
  --min-severity <level>         Only report high, medium or low and above (default: low)
  --enable-encoding-detection    Also decode Base64/hex/URL-encoded content before scanning

Redaction:
  --redact                       Replace findings with [REDACTED_TYPE] and print to stdout
  --redact --out <path>          Write the redacted text to a file
  --redact --dry-run             Report what would be redacted without writing output

Claude Code proxy options (then set ANTHROPIC_BASE_URL=http://127.0.0.1:<port>):
  --port <n>                     Listen port on 127.0.0.1 (default 8787)
  --upstream <url>               Anthropic API base URL (default https://api.anthropic.com)
  --config <path>                LeakShield config file (default: discovered from the working directory)
  --attachments block|allow      Refuse images and PDFs (default) or forward their bytes unscanned

pi (the LeakShield extension runs inside pi; see docs/pi.md):
  Register node_modules/leakshield/dist/adapters/pi/extension.js as the first entry of
  pi settings.extensions, or start pi with -e <path>. Check it with
  leakshield --doctor pi; LEAKSHIELD_CONFIG selects the guard config file.

Forget options:
  --path <file>                  Mapping store location (default: ~/.local/share/leakshield/SGP.db)

Other:
  --version, -v                  Show the LeakShield version

Exit codes: 0 = safe, 1 = findings detected, 2 = file not found
`;

/**
 * Options whose next argument is their value. A flag-shaped value (for example
 * `--text "--version"`) is content, not a top-level flag; skip it so the
 * version/help checks do not hijack a scan.
 */
const VALUE_OPTIONS = new Set([
  "--port",
  "--session",
  "--path",
  "--text",
  "--file",
  "--dir",
  "--ext",
  "--format",
  "--min-severity",
  "--out",
  "--upstream",
  "--config",
  "--attachments",
]);

/** The arguments that are not the value of an option before them. */
function topLevelArgs(args: readonly string[]): string[] {
  const found: string[] = [];
  for (let index = 2; index < args.length; index += 1) {
    found.push(args[index]);
    if (VALUE_OPTIONS.has(args[index])) index += 1;
  }
  return found;
}

function hasTopLevelFlag(args: readonly string[], flags: readonly string[]): boolean {
  return topLevelArgs(args).some((arg) => flags.includes(arg));
}

/**
 * Wider than an exact match: a mistyped hook command must reach the hook and
 * be refused there. A `--port` without its number would otherwise hide the flag.
 */
export function isClaudeCodeHookRequest(args: readonly string[]): boolean {
  const flag = "--claude-code-hook";
  return topLevelArgs(args).some((arg) => arg.startsWith(flag))
    || args.some((arg, index) => arg === "--port" && args[index + 1]?.startsWith(flag));
}

export function isHelpRequest(args: readonly string[]): boolean {
  return hasTopLevelFlag(args, ["--help", "-h"]);
}

export function isVersionRequest(args: readonly string[]): boolean {
  return hasTopLevelFlag(args, ["--version", "-v"]);
}
