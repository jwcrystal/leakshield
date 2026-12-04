import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { describe, expect, it } from "vitest";
import {
  claudeCodeEncodingDepth,
  runClaudeCodeDoctor,
  type ClaudeCodeDoctorDeps,
  type ProxyProbe,
} from "../src/adapters/claude-code/doctor.js";
import { doctorExitCode, formatDoctorReport, type DoctorReport } from "../src/doctor-report.js";

const HOME = "/home/u";
const CWD = "/work/p";

function deps(over: {
  files?: Record<string, string>;
  env?: Record<string, string>;
  probe?: (url: string) => ProxyProbe;
  claude?: string | null;
} = {}): ClaudeCodeDoctorDeps & { probed: string[] } {
  const probed: string[] = [];
  return {
    probed,
    claudeVersion: () => (over.claude === undefined ? "2.1.321 (Claude Code)" : over.claude),
    readIfExists: (file) => over.files?.[file] ?? null,
    probeProxy: async (url) => {
      probed.push(url);
      return over.probe ? over.probe(url) : { ok: false, reason: "unreachable" };
    },
    env: over.env ?? {},
    cwd: CWD,
    home: HOME,
  };
}

const userSettings = path.join(HOME, ".claude", "settings.json");
const projectLocal = path.join(CWD, ".claude", "settings.local.json");
const byId = (checks: Awaited<ReturnType<typeof runClaudeCodeDoctor>>, id: string) => checks.find((c) => c.id === id);

describe("Claude Code doctor", () => {
  it("skips when claude is not installed", async () => {
    const checks = await runClaudeCodeDoctor(deps({ claude: null }));
    expect(checks).toEqual([expect.objectContaining({ id: "claude-code", state: "skip" })]);
  });

  it("resolves the proxy's default config and ignores LEAKSHIELD_CONFIG", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-doctor-"));
    const dir = path.join(tmp, ".leakshield");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "guard.config.yaml");
    const previous = process.env.LEAKSHIELD_CONFIG;
    try {
      fs.writeFileSync(file, "settings:\n  encoding_depth: 2\n", "utf-8");
      expect(claudeCodeEncodingDepth(tmp)).toEqual({ depth: 2, deprecated: false });

      // The proxy ignores this variable; doctor must not read it either.
      process.env.LEAKSHIELD_CONFIG = "/nonexistent/leakshield.yaml";
      expect(claudeCodeEncodingDepth(tmp)).toEqual({ depth: 2, deprecated: false });

      fs.writeFileSync(file, "settings:\n  encoding_detection: true\n", "utf-8");
      expect(claudeCodeEncodingDepth(tmp)).toEqual({ depth: 1, deprecated: true });
    } finally {
      if (previous === undefined) delete process.env.LEAKSHIELD_CONFIG;
      else process.env.LEAKSHIELD_CONFIG = previous;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports the effective encoding depth and the deprecated alias", async () => {
    const nested = await runClaudeCodeDoctor({
      ...deps(),
      encodingDepth: () => ({ depth: 2, deprecated: false }),
    });
    expect(byId(nested, "claude-code-encoding-depth")?.state).toBe("ok");
    expect(byId(nested, "claude-code-encoding-depth")?.detail).toContain(
      "Encoding depth 2 (nested (two layers))",
    );

    const legacy = await runClaudeCodeDoctor({
      ...deps(),
      encodingDepth: () => ({ depth: 1, deprecated: true }),
    });
    expect(byId(legacy, "claude-code-encoding-depth")?.state).toBe("warn");
    expect(byId(legacy, "claude-code-encoding-depth")?.detail).toContain("deprecated");
    expect(byId(legacy, "claude-code-encoding-depth")?.fix).toContain("settings.encoding_depth");
  });

  it("warns when ANTHROPIC_BASE_URL is not set anywhere", async () => {
    const d = deps();
    const check = byId(await runClaudeCodeDoctor(d), "claude-code-proxy");
    expect(check?.state).toBe("warn");
    expect(check?.fix).toContain("leakshield --claude-code-proxy");
    expect(d.probed).toEqual([]);
  });

  it("reports ok when settings point at a running LeakShield proxy", async () => {
    const d = deps({
      files: { [userSettings]: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8787" } }) },
      probe: () => ({ ok: true, upstream: "https://api.anthropic.com" }),
    });
    const check = byId(await runClaudeCodeDoctor(d), "claude-code-proxy");
    expect(check?.state).toBe("ok");
    expect(check?.detail).toContain(userSettings);
    expect(d.probed).toEqual(["http://127.0.0.1:8787"]);
  });

  it("fails when the base URL is local but nothing answers", async () => {
    const check = byId(await runClaudeCodeDoctor(deps({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8787" } })), "claude-code-proxy");
    expect(check?.state).toBe("fail");
  });

  it("warns when the base URL is some other gateway", async () => {
    const check = byId(await runClaudeCodeDoctor(deps({
      env: { ANTHROPIC_BASE_URL: "https://gateway.example" },
      probe: () => ({ ok: false, reason: "not-leakshield" }),
    })), "claude-code-proxy");
    expect(check?.state).toBe("warn");
  });

  it("lets project-local settings win over user settings and the shell", async () => {
    const d = deps({
      files: {
        [userSettings]: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://user.example" } }),
        [projectLocal]: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9000" } }),
      },
      env: { ANTHROPIC_BASE_URL: "https://shell.example" },
      probe: () => ({ ok: true, upstream: null }),
    });
    const checks = await runClaudeCodeDoctor(d);
    expect(d.probed).toEqual(["http://127.0.0.1:9000"]);
    expect(byId(checks, "claude-code-env")?.state).toBe("warn");
  });

  it("warns when a Bedrock or Vertex provider bypasses the base URL", async () => {
    const checks = await runClaudeCodeDoctor(deps({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
    expect(byId(checks, "claude-code-provider")?.state).toBe("warn");
  });

  it("warns when the embedding host manages the provider", async () => {
    const checks = await runClaudeCodeDoctor(deps({ env: { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" } }));
    expect(byId(checks, "claude-code-host-managed")?.state).toBe("warn");
  });

  it("warns about unreadable settings instead of failing", async () => {
    const checks = await runClaudeCodeDoctor(deps({ files: { [userSettings]: "{ not json" } }));
    expect(byId(checks, "claude-code-settings")?.state).toBe("warn");
  });
});

describe("doctor report with Claude Code", () => {
  const base: DoctorReport = { status: "HOST_MISSING", hostVersion: null, hostGeneration: null, configPath: null, checks: [] };

  it("exits 0 on a Claude-Code-only machine whose proxy is in place", () => {
    expect(doctorExitCode(base)).toBe(1);
    expect(doctorExitCode({ ...base, claudeCode: [{ id: "claude-code-proxy", state: "ok", detail: "x" }] })).toBe(0);
    expect(doctorExitCode({ ...base, claudeCode: [{ id: "claude-code-proxy", state: "warn", detail: "x" }] })).toBe(1);
    expect(doctorExitCode({ ...base, status: "PROTECTED" })).toBe(0);
  });

  it("keeps every other OpenCode status as it was", () => {
    const proxied = [{ id: "claude-code-proxy", state: "ok" as const, detail: "x" }];
    expect(doctorExitCode({ ...base, status: "BROKEN", claudeCode: proxied })).toBe(1);
    expect(doctorExitCode({ ...base, status: "NOT_REGISTERED", claudeCode: proxied })).toBe(1);
    expect(doctorExitCode({ ...base, status: "PARTIAL", claudeCode: proxied })).toBe(0);
  });

  it("does not count Claude Code as protected when a provider bypasses the proxy", () => {
    const ok = { id: "claude-code-proxy", state: "ok" as const, detail: "x" };
    for (const id of ["claude-code-provider", "claude-code-host-managed"]) {
      expect(doctorExitCode({ ...base, claudeCode: [{ id, state: "warn", detail: "x" }, ok] })).toBe(1);
    }
  });

  it("fails when Claude Code points at a proxy that is not running", () => {
    const dead = [{ id: "claude-code-proxy", state: "fail" as const, detail: "x" }];
    expect(doctorExitCode({ ...base, status: "PROTECTED", claudeCode: dead })).toBe(1);
  });

  it("prints the Claude Code section", () => {
    const text = formatDoctorReport({ ...base, claudeCode: [{ id: "claude-code-proxy", state: "warn", detail: "not set", fix: "run it" }] });
    expect(text).toContain("Claude Code:");
    expect(text).toContain("[WARN] claude-code-proxy: not set");
  });
});
