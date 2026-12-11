/**
 * P1 regression: proxy and transport bypass.
 *
 * Acceptance: a controlled path cannot be bypassed, and every uncovered path
 * is declared. The runtime checks count what actually reached an upstream; the
 * declaration checks read the same capability rows the doctor prints.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { createPiGuard, UNSUPPORTED_MODEL } from "../src/adapters/pi/guard.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { CLAUDE_CODE_CAPABILITIES } from "../src/adapters/claude-code/capabilities.js";
import { OPENCODE_CAPABILITIES } from "../src/adapters/opencode/capabilities.js";
import { PI_CAPABILITIES } from "../src/adapters/pi/capabilities.js";
import { loadConfig } from "../src/config/loader.js";
import { assertCapabilities, capabilityVerdict } from "../src/types/capabilities.js";

const config = loadConfig(undefined, process.cwd());
const KEY = "sk-QwertyuiopAsdfghjklZx";
const TOKEN_RE = /\[SGP2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/;

type Hook = (event: unknown) => Promise<unknown> | unknown;

const guards: Array<ReturnType<typeof createTransparentSessionGuard>> = [];
afterEach(async () => {
  while (guards.length > 0) await guards.pop()!.dispose();
});

async function armOpencode(wireProtection: boolean): Promise<(name: string) => Hook | undefined> {
  const hooks = new Map<string, Hook>();
  const hookFor = (domain: string) => async (name: string, callback: unknown) => {
    hooks.set(`${domain}:${name}`, callback as Hook);
    return { dispose: async () => undefined };
  };
  const guard = createTransparentSessionGuard(config, "block", wireProtection);
  guards.push(guard);
  await guard.setup({
    session: { hook: hookFor("session") },
    tool: { hook: hookFor("tool") },
    aisdk: { hook: hookFor("aisdk") },
  } as never);
  return (name: string) => {
    const hit = hooks.get(name);
    return hit === undefined ? undefined : async (event: unknown) => hit(event);
  };
}

function messagesRequest(text: string): Request {
  return new Request("http://127.0.0.1:8787/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "synthetic", "x-claude-code-session-id": "sess-1" },
    body: JSON.stringify({ model: "claude-test", max_tokens: 32, messages: [{ role: "user", content: [{ type: "text", text }] }] }),
  });
}

describe("proxy bypass verification", () => {
  it("refuses a Claude Code route and an upstream redirect before either bypasses the proxy", async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (input: Request) => {
      sent.push({ url: input.url, body: await input.clone().text() });
      return new Response(null, { status: 307, headers: { location: "https://other.example/v1/messages" } });
    }) as typeof fetch;
    const proxy = createClaudeCodeProxy({ config, fetch: fetchImpl, log: () => {} });
    try {
      const other = await proxy.handle(new Request("http://127.0.0.1:8787/v1/complete", {
        method: "POST",
        body: JSON.stringify({ prompt: `token ${KEY}` }),
      }));
      expect(other.status).toBe(400);
      expect((await other.json()).error.message).toContain("[proxy-route]");
      expect(sent).toHaveLength(0);

      const redirected = await proxy.handle(messagesRequest(`token ${KEY}`));
      expect(redirected.status).toBe(400);
      expect((await redirected.json()).error.message).toContain("[proxy-redirect]");
      // Exactly one upstream attempt: the 307 is not followed to another host.
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toContain("api.anthropic.com/v1/messages");
      expect(sent[0].body).not.toContain(KEY);
      expect(sent[0].body).toMatch(TOKEN_RE);
    } finally {
      proxy.dispose();
    }
  });

  it("refuses a pi transport and a pi route before dispatch", async () => {
    const sent: string[] = [];
    const fetchImpl = (async (input: Request) => {
      sent.push(await input.clone().text());
      return Response.json({ ok: true });
    }) as typeof fetch;
    const guard = createPiGuard({ config, fetchImpl });
    guard.setSession("session-1");
    guard.setModel({ api: "openai-codex-responses", provider: "openai", id: "codex", baseUrl: "https://api.example.test" });
    const request = (path: string) => new Request(`https://api.example.test${path}`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: KEY }] }),
    });
    const unsupported = await guard.handle(request("/v1/chat/completions"));
    expect(unsupported.status).toBe(400);
    expect(await unsupported.text()).toContain(UNSUPPORTED_MODEL);
    expect(sent).toHaveLength(0);

    guard.setModel({ api: "openai-completions", provider: "openai", id: "gpt-test", baseUrl: "https://api.example.test" });
    const unknownRoute = await guard.handle(request("/v1/embeddings"));
    expect(unknownRoute.status).toBe(400);
    expect(await unknownRoute.text()).toContain("LeakShield ");
    expect(sent).toHaveLength(0);
  });

  it("refuses an OpenCode route in wire mode; hook-only declares the gap instead", async () => {
    const wire = await armOpencode(true);
    const send = wire("session:http.request");
    expect(send).toBeDefined();
    const event = {
      sessionID: "session-1",
      kind: "primary",
      request: new Request("https://gateway.example/alpha/generate", {
        method: "POST",
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: KEY }] }),
      }),
    };
    let forwarded = 0;
    await expect((async () => {
      await send!(event);
      forwarded += 1;
    })()).rejects.toThrow("LeakShield");
    expect(forwarded).toBe(0);
    expect(await event.request.clone().text()).toContain(KEY);
  });

  it("declares every path that is not protected", async () => {
    const hookOnly = await armOpencode(false);
    for (const name of [
      "session:http.request",
      "session:experimental.ws.handshake",
      "session:experimental.ws.send",
      "aisdk:sdk",
      "aisdk:language",
    ]) {
      expect(hookOnly(name)).toBeUndefined();
    }

    expect(OPENCODE_CAPABILITIES.transports.nonFetch.state).toBe("unknown");
    expect(OPENCODE_CAPABILITIES.transports.nonFetch.note).toContain("#110");
    expect(OPENCODE_CAPABILITIES.residuals.join("\n")).toContain("hook-first");
    expect(CLAUDE_CODE_CAPABILITIES.transports.nonFetch.state).toBe("outside");
    expect(CLAUDE_CODE_CAPABILITIES.transports.nonFetch.note).toBeDefined();
    expect(PI_CAPABILITIES.transports.nonFetch.state).toBe("refused");

    for (const declaration of [OPENCODE_CAPABILITIES, PI_CAPABILITIES, CLAUDE_CODE_CAPABILITIES]) {
      expect(() => assertCapabilities(declaration)).not.toThrow();
    }
    // An unaudited row keeps the host verdict at PARTIAL; it is never printed
    // as full protection.
    expect(capabilityVerdict(OPENCODE_CAPABILITIES).verdict).toBe("PARTIAL");
    expect(capabilityVerdict(CLAUDE_CODE_CAPABILITIES).verdict).toBe("PARTIAL");
  });
});
