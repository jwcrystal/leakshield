/**
 * P1 regression: a compaction summary continues the same session mapping.
 *
 * Acceptance: protection does not degrade across compaction, a refused
 * compaction does not partially rewrite the live payload, and a second
 * session never picks up the first session's placeholders.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import type { GuardConfig } from "../src/types.js";

const baseConfig: GuardConfig = {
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
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const TOKEN_RE = /\[SGP1:[0-9a-f]{32}-\d{8,12}\]|\[SGP2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/g;
const ENDPOINT = "https://provider.example.com/v1/chat/completions";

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
  const guard = createTransparentSessionGuard(baseConfig);
  guards.push(guard);
  await guard.setup({
    session: { hook: hookFor("session") },
    tool: { hook: hookFor("tool") },
    aisdk: { hook: hookFor("aisdk") },
  } as never);
  return (name: string) => {
    const hit = hooks.get(name);
    if (hit === undefined) throw new Error(`missing hook ${name}`);
    // Normalize a synchronous refusal to a rejection, like the host does.
    return async (event: unknown) => hit(event);
  };
}

function contextEvent(sessionID: string, text: string): Record<string, unknown> {
  return {
    sessionID,
    model: { providerID: "openai", id: "gpt-test" },
    system: [{ type: "text", text: `system ${text}` }],
    messages: [{ id: "msg-1", role: "user", content: [{ type: "text", text }] }],
    options: {},
  };
}

function tokensIn(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

function uniqueToken(text: string): string {
  const tokens = [...new Set(tokensIn(text))];
  expect(tokens).toHaveLength(1);
  return tokens[0];
}

function chatRequest(text: string): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" },
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: text }] }),
  });
}

function chatReply(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("compaction mapping continuity", () => {
  it("carries the session mapping into the compaction summary and its reply", async () => {
    const call = await arm();
    const primary = contextEvent("session-1", ALICE);
    await call("session:context")(primary);
    const aliceToken = uniqueToken(JSON.stringify(primary));

    const compaction: Record<string, unknown> = {
      sessionID: "session-1",
      model: { providerID: "openai", id: "gpt-test" },
      system: [{ type: "text", text: `previous summary: ${aliceToken}` }],
      // The summary replays the owned placeholder and introduces new content.
      messages: [{ id: "msg-2", role: "user", content: [{ type: "text", text: `keep ${ALICE} and ${KEY}` }] }],
      options: {},
    };
    await call("session:compaction")(compaction);
    const compacted = JSON.stringify(compaction);
    expect(compacted).not.toContain(ALICE);
    expect(compacted).not.toContain(KEY);
    expect(compacted).toContain(aliceToken);
    expect(tokensIn(compacted).filter((token) => token === aliceToken)).toHaveLength(2);
    const keyToken = tokensIn(compacted).find((token) => token !== aliceToken);
    expect(keyToken).toBeDefined();

    const request = { sessionID: "session-1", kind: "compaction", request: chatRequest(`summary ${aliceToken} ${keyToken}`) };
    await call("session:http.request")(request);
    const body = await request.request.clone().text();
    expect(body).toContain(aliceToken);
    expect(body).not.toContain(ALICE);

    const reply = { ...request, response: chatReply(`recap ${aliceToken} and ${keyToken}`) };
    await call("session:http.response")(reply);
    const restored = JSON.parse(await reply.response.clone().text()).choices[0].message.content;
    expect(restored).toBe(`recap ${ALICE} and ${KEY}`);
  });

  it("refuses a compaction before publishing any of its masked leaves", async () => {
    const call = await arm();
    const primary = contextEvent("session-1", ALICE);
    await call("session:context")(primary);
    const aliceToken = uniqueToken(JSON.stringify(primary));

    // A structural identifier is preserved verbatim; a sensitive one refuses
    // the whole compaction. The system leaf is maskable on its own, so an
    // implementation that published earlier masked leaves before the later
    // failure would leave the placeholder behind here.
    const compaction: Record<string, unknown> = {
      sessionID: "session-1",
      model: { providerID: "openai", id: "gpt-test" },
      system: [{ type: "text", text: `mail ${ALICE}` }],
      messages: [{ id: KEY, role: "user", content: [{ type: "text", text: "unchanged body" }] }],
      options: {},
    };
    await expect(call("session:compaction")(compaction)).rejects.toThrow("LeakShield");
    expect((compaction.system as Array<{ text: string }>)[0].text).toBe(`mail ${ALICE}`);
    expect((compaction.messages as Array<{ id: string; content: Array<{ text: string }> }>)[0].id).toBe(KEY);
    expect((compaction.messages as Array<{ content: Array<{ text: string }> }>)[0].content[0].text).toBe("unchanged body");

    // The earlier mapping is intact after the refusal.
    const request = { sessionID: "session-1", kind: "primary", request: chatRequest(`again ${aliceToken}`) };
    await call("session:http.request")(request);
    const reply = { ...request, response: chatReply(`saw ${aliceToken}`) };
    await call("session:http.response")(reply);
    expect(await reply.response.clone().text()).toContain(ALICE);
  });

  it("does not hydrate a compaction in another session", async () => {
    const call = await arm();
    const primary = contextEvent("session-a", ALICE);
    await call("session:context")(primary);
    const aliceToken = uniqueToken(JSON.stringify(primary));

    const foreign: Record<string, unknown> = {
      sessionID: "session-b",
      model: { providerID: "openai", id: "gpt-test" },
      system: [{ type: "text", text: `unknown placeholder ${aliceToken}` }],
      messages: [{ id: "msg-b", role: "user", content: [{ type: "text", text: BOB }] }],
      options: {},
    };
    await call("session:compaction")(foreign);
    const protectedForeign = JSON.stringify(foreign);
    expect(protectedForeign).toContain(aliceToken);
    expect(protectedForeign).not.toContain(BOB);
    expect(protectedForeign).not.toContain(ALICE);
    const bobToken = tokensIn(protectedForeign).find((token) => token !== aliceToken);
    expect(bobToken).toBeDefined();
    expect(bobToken).not.toBe(aliceToken);

    // Session A still restores its own placeholder; B's placeholder is not
    // resolvable there.
    const request = { sessionID: "session-a", kind: "compaction", request: chatRequest(`${aliceToken}`) };
    await call("session:http.request")(request);
    const reply = { ...request, response: chatReply(`${aliceToken} ${bobToken}`) };
    await call("session:http.response")(reply);
    const text = await reply.response.clone().text();
    expect(text).toContain(ALICE);
    expect(text).toContain(bobToken);
    expect(text).not.toContain(BOB);
  });
});
