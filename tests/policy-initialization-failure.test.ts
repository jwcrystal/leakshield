/**
 * P0 regression: a policy or core initialization failure must leave every
 * protected path closed. The host may own dispatch, so the acceptance is
 * enforced where the guard can prove it: every registered hook refuses, and a
 * dispatcher that counts forwarded requests stays at zero.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import leakshieldPlugin from "../src/adapters/opencode/plugin.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import type { GuardConfig } from "../src/types.js";

const INIT_FAILED = "LeakShield initialization failed";
const ENDPOINT = "https://provider.example.com/v1/chat/completions";
const KEY = "sk-QwertyuiopAsdfghjklZx";

const temporaryDirectories: string[] = [];
afterAll(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const guards: Array<ReturnType<typeof createTransparentSessionGuard>> = [];
afterEach(async () => {
  while (guards.length > 0) await guards.pop()!.dispose();
  vi.restoreAllMocks();
});

interface PluginHarness {
  callbacks: Map<string, (event: unknown) => Promise<unknown> | unknown>;
  transforms: number;
}

async function setupPlugin(options: unknown): Promise<PluginHarness> {
  const callbacks = new Map<string, (event: unknown) => Promise<unknown> | unknown>();
  const hookFor = (domain: string) => async (name: string, callback: unknown) => {
    callbacks.set(`${domain}:${name}`, callback as (event: unknown) => Promise<unknown> | unknown);
    return { dispose: async () => undefined };
  };
  const harness: PluginHarness = { callbacks, transforms: 0 };
  await leakshieldPlugin.setup({
    options,
    location: { directory: process.cwd() },
    session: { hook: hookFor("session") },
    tool: { hook: hookFor("tool") },
    aisdk: { hook: hookFor("aisdk") },
    provider: {
      transform: async () => {
        harness.transforms += 1;
        return { dispose: async () => undefined };
      },
    },
  } as never);
  return harness;
}

function validRequest(): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: `token ${KEY}` }] }),
  });
}

/** Counts a request only when the hook lets it through to the host. */
async function dispatch(
  hook: (event: unknown) => Promise<unknown> | unknown,
  counter: { forwarded: number },
): Promise<void> {
  const event = { sessionID: "session-1", kind: "primary", request: validRequest() };
  await hook(event);
  counter.forwarded += 1;
}

function invalidConfigFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "leakshield-policy-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "guard.config.yaml");
  writeFileSync(path, "settings:\n  max_chars: not-a-number\n", "utf8");
  return path;
}

describe("policy initialization failure", () => {
  it("fails closed on an invalid policy file without arming provider transformation", async () => {
    const { callbacks, transforms } = await setupPlugin({ mode: "transparent", configPath: invalidConfigFile() });
    expect(callbacks.size).toBe(12);
    const names = [...callbacks.keys()];
    expect(names).toEqual(expect.arrayContaining(["session:http.request", "tool:execute.before", "aisdk:sdk"]));

    const counter = { forwarded: 0 };
    for (const name of names) {
      await expect(dispatch(callbacks.get(name)!, counter)).rejects.toThrow(INIT_FAILED);
    }
    expect(counter.forwarded).toBe(0);
    expect(transforms).toBe(0);
  });

  it("fails closed when an explicitly configured policy file is missing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "leakshield-policy-"));
    temporaryDirectories.push(directory);
    const missing = join(directory, "does-not-exist.yaml");
    const { callbacks, transforms } = await setupPlugin({ mode: "transparent", configPath: missing });
    expect(callbacks.size).toBe(12);
    await expect(dispatch(callbacks.get("session:http.request")!, { forwarded: 0 })).rejects.toThrow(INIT_FAILED);
    expect(transforms).toBe(0);
  });

  it("fails closed when the core cannot be built from its config", async () => {
    const invalid: GuardConfig = {
      nda_keywords: [],
      private_domains: [],
      custom_rules: [],
      settings: {
        max_chars: 0,
        show_line_numbers: true,
        preview_length: 60,
        encoding_depth: 0,
      },
    };
    const hooks = new Map<string, (event: unknown) => Promise<unknown> | unknown>();
    const hookFor = (domain: string) => async (name: string, callback: unknown) => {
      hooks.set(`${domain}:${name}`, callback as (event: unknown) => Promise<unknown> | unknown);
      return { dispose: async () => undefined };
    };
    const guard = createTransparentSessionGuard(invalid);
    guards.push(guard);
    await guard.setup({
      session: { hook: hookFor("session") },
      tool: { hook: hookFor("tool") },
      aisdk: { hook: hookFor("aisdk") },
    } as never);

    let forwarded = 0;
    for (const [, callback] of hooks) {
      await expect((async () => {
        const event = { sessionID: "session-1", kind: "primary", request: validRequest(), prompt: { text: KEY } };
        await callback(event);
        forwarded += 1;
      })()).rejects.toThrow(INIT_FAILED);
    }
    expect(forwarded).toBe(0);
  });
});
