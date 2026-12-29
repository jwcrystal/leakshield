/**
 * P0 regression: cancellation and retry race.
 *
 * Acceptance: a cancelled attempt is not re-forwarded, the retry passes
 * protection again, and cancellation still reaches the provider (the guard
 * never swallows an abort as a masking refusal).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: [],
  private_domains: [],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_depth: 0,
  },
};

const KEY = "sk-QwertyuiopAsdfghjklZx";
const TOKEN_RE = /\[SGP2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/;
const ENDPOINT = "https://provider.example.com/v1/chat/completions";
const PI_ENDPOINT = "https://api.example.test/v1/chat/completions";

type Hook = (event: unknown) => Promise<unknown> | unknown;

const guards: Array<ReturnType<typeof createTransparentSessionGuard>> = [];
afterEach(async () => {
  while (guards.length > 0) await guards.pop()!.dispose();
});

async function arm(): Promise<(name: string) => Hook> {
  const hooks = new Map<string, Hook>();
  const hookFor = (domain: string) => async (name: string, callback: unknown) => {
    hooks.set(`${domain}:${name}`, callback as Hook);
    return { dispose: async () => undefined };
  };
  const guard = createTransparentSessionGuard(config);
  guards.push(guard);
  await guard.setup({
    session: { hook: hookFor("session") },
    tool: { hook: hookFor("tool") },
    aisdk: { hook: hookFor("aisdk") },
  } as never);
  return (name: string) => {
    const hit = hooks.get(name);
    if (hit === undefined) throw new Error(`missing hook ${name}`);
    return async (event: unknown) => hit(event);
  };
}

function chatRequest(text: string, signal?: AbortSignal): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: text }] }),
    signal,
  });
}

function piRequest(text: string, signal?: AbortSignal): Request {
  return new Request(PI_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: text }] }),
    signal,
  });
}

function chatReply(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("cancellation and retry race", () => {
  it("keeps the abort signal on the remasked request", async () => {
    const call = await arm();
    const controller = new AbortController();
    const event = { sessionID: "session-1", kind: "primary", request: chatRequest(KEY, controller.signal) };
    await call("session:http.request")(event);

    const masked = event.request as Request;
    expect(await masked.clone().text()).not.toContain(KEY);
    expect(masked.signal.aborted).toBe(false);

    const reason = new DOMException("synthetic cancellation", "AbortError");
    controller.abort(reason);
    expect(masked.signal.aborted).toBe(true);
    expect(masked.signal.reason).toBe(reason);
  });

  it("re-protects the retry instead of replaying the cancelled request", async () => {
    const call = await arm();
    const controller = new AbortController();
    const cancelled = { sessionID: "session-1", kind: "primary", request: chatRequest(KEY, controller.signal) };
    await call("session:http.request")(cancelled);
    const firstBody = await (cancelled.request as Request).clone().text();
    const firstToken = firstBody.match(TOKEN_RE)?.[0];
    expect(firstToken).toBeDefined();

    controller.abort();

    const retry = { sessionID: "session-1", kind: "primary", request: chatRequest(KEY) };
    await call("session:http.request")(retry);
    const retryBody = await (retry.request as Request).clone().text();
    expect(retryBody).not.toContain(KEY);
    expect(retryBody.match(TOKEN_RE)?.[0]).toBe(firstToken);
    expect((retry.request as Request).signal.aborted).toBe(false);

    // A cancelled request's reply object is not reused for the retry: the
    // retry gets its own restoration from its own masked request.
    const reply = { ...retry, response: chatReply(`key ${firstToken}`) };
    await call("session:http.response")(reply);
    const restored = JSON.parse(await reply.response.clone().text()).choices[0].message.content;
    expect(restored).toBe(`key ${KEY}`);
  });

  it("propagates an abort through the pi fetch boundary and masks the retry", async () => {
    const seen: string[] = [];
    let calls = 0;
    const fetchImpl = (async (input: Request) => {
      seen.push(await input.clone().text());
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) resolve();
          else input.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new DOMException("synthetic cancellation", "AbortError");
      }
      const token = seen[0].match(TOKEN_RE)?.[0] ?? "none";
      return Response.json({ choices: [{ message: { role: "assistant", content: `key ${token}` } }] });
    }) as typeof fetch;
    const guard = createPiGuard({ config, fetchImpl });
    guard.setSession("session-1");
    guard.setModel({ api: "openai-completions", provider: "openai", id: "gpt-test", baseUrl: "https://api.example.test" });

    const controller = new AbortController();
    const pending = guard.handle(piRequest(KEY, controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain(KEY);
    expect(seen[0]).toMatch(TOKEN_RE);

    const retry = await guard.handle(piRequest(KEY));
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toContain(KEY);
    expect(seen[1].match(TOKEN_RE)?.[0]).toBe(seen[0].match(TOKEN_RE)?.[0]);
    const body = await retry.json();
    expect(body.choices[0].message.content).toBe(`key ${KEY}`);
  });
});
