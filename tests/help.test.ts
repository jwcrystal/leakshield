import { describe, it, expect } from "vitest";
import { HELP_TEXT, isHelpRequest, isVersionRequest } from "../src/help.js";

describe("CLI help", () => {
  it("recognises --help and -h", () => {
    expect(isHelpRequest(["node", "cli.js", "--help"])).toBe(true);
    expect(isHelpRequest(["node", "cli.js", "--cli", "-h"])).toBe(true);
    expect(isHelpRequest(["node", "cli.js", "--cli", "--text", "hello"])).toBe(false);
    expect(isHelpRequest(["node", "cli.js", "--text", "--help"])).toBe(false);
  });

  it("recognises --version and -v", () => {
    expect(isVersionRequest(["node", "cli.js", "--version"])).toBe(true);
    expect(isVersionRequest(["node", "cli.js", "--cli", "-v"])).toBe(true);
    expect(isVersionRequest(["node", "cli.js", "--cli", "--text", "hello"])).toBe(false);
    expect(isVersionRequest(["node", "cli.js", "--text", "--version"])).toBe(false);
    expect(isVersionRequest(["node", "cli.js", "--text", "-v"])).toBe(false);
    expect(isVersionRequest(["node", "cli.js", "--text", "hello", "--version"])).toBe(true);
  });

  it("documents every flag the entry points parse", () => {
    const flags = [
      "--cli", "--web", "--port", "--doctor", "--forget", "--all", "--session", "--path",
      "--text", "--file", "--dir", "--ext", "--stdin", "--allow-outside",
      "--format", "--min-severity", "--enable-encoding-detection",
      "--version", "-v",
      "--redact", "--out", "--dry-run",
      "--claude-code-proxy", "--upstream", "--config", "--attachments",
    ];
    for (const flag of flags) expect(HELP_TEXT).toContain(flag);
  });
});
