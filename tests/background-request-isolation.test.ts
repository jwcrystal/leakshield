/**
 * P0 regression: a foreground request and a background request (title /
 * generate / compaction summary) run against one session's mapping.
 *
 * Acceptance: no cross-scope restore, and no plaintext leaves for a request
 * that the guard accepted. Host scheduling is not simulated here; the guard is
 * driven through its own hooks with interleaved awaits and out-of-order
 * replies.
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
    encoding_depth: 1,
  },
};

// Letters only: a digit run would nest a phone finding inside the credential.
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

function prepared(sessionID: string, text: string): Record<string, unknown> {
  return {
    sessionID,
    model: { providerID: "openai", id: "gpt-test" },
    system: [{ type: "text", text }],
    messages: [{ id: "msg-1", role: "user", content: [{ type: "text", text }] }],
    options: {},
  };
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

function tokensIn(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

describe("background request isolation", () => {
  it("keeps one stable mapping per session without mixing snapshots across kinds", async () => {
    const call = await arm();

    const primary = prepared("session-1", `owner ${ALICE}`);
    const title = prepared("session-1", `title for ${ALICE}`);
    (title.messages as Array<{ content: Array<{ text: string }> }>)[0].content[0].text = "title-only wording";

    await call("session:context")(primary);
    await call("session:title")(title);

    const primaryText = JSON.stringify(primary);
    const titleText = JSON.stringify(title);
    expect(primaryText).not.toContain(ALICE);
    expect(titleText).not.toContain(ALICE);
    expect(primaryText).not.toContain("title-only wording");
    expect(titleText).not.toContain(`owner ${ALICE}`);
    // Same value, same session: one placeholder, so a later turn can restore it.
    const unique = new Set([...tokensIn(primaryText), ...tokensIn(titleText)]);
    expect(unique.size).toBe(1);
    expect(tokensIn(primaryText).length).toBeGreaterThan(0);
    expect(tokensIn(titleText).length).toBeGreaterThan(0);
  });

  it("restores interleaved replies only from their own session scope", async () => {
    const call = await arm();
    const aliceTurn = prepared("session-a", ALICE);
    const aliceTitle = prepared("session-a", `summary about ${ALICE}`);
    const bobTurn = prepared("session-b", BOB);
    await call("session:context")(aliceTurn);
    await call("session:title")(aliceTitle);
    await call("session:context")(bobTurn);
    const aliceToken = tokensIn(JSON.stringify(aliceTurn))[0];
    const bobToken = tokensIn(JSON.stringify(bobTurn))[0];
    expect(aliceToken).toBeDefined();
    expect(bobToken).toBeDefined();
    expect(aliceToken).not.toBe(bobToken);

    const dispatched: string[] = [];
    const requests = {
      primary: { sessionID: "session-a", kind: "primary", request: chatRequest(`primary carries ${KEY}`) },
      title: { sessionID: "session-a", kind: "title", request: chatRequest(`title carries ${KEY}`) },
      other: { sessionID: "session-b", kind: "primary", request: chatRequest(`other carries ${BOB}`) },
    };
    await Promise.all(
      Object.values(requests).map(async (event) => {
        await call("session:http.request")(event);
        dispatched.push(await event.request.clone().text());
      }),
    );
    expect(dispatched).toHaveLength(3);
    for (const body of dispatched) {
      expect(body).not.toContain(KEY);
      expect(body).not.toContain(BOB);
    }
    const primaryToken = tokensIn(dispatched.find((body) => body.includes("primary carries")) ?? "")[0];
    const titleToken = tokensIn(dispatched.find((body) => body.includes("title carries")) ?? "")[0];
    expect(primaryToken).toBe(titleToken);

    // Replies arrive in reverse order. Each one may restore only the tokens
    // that belong to its own request's session.
    const order = [requests.other, requests.title, requests.primary];
    for (const event of order) {
      const token = tokensIn(await event.request.clone().text())[0];
      const reply = { ...event, response: chatReply(`saw ${token}`) };
      await call("session:http.response")(reply);
      const restored = JSON.parse(await reply.response.clone().text()).choices[0].message.content;
      expect(restored).not.toBe(`saw ${token}`);
    }

    // A reply for session B that quotes session A's placeholder stays literal:
    // no cross-scope restoration and no original value.
    const foreign = { ...requests.other, response: chatReply(`leak ${aliceToken}`) };
    await call("session:http.response")(foreign);
    const foreignText = await foreign.response.clone().text();
    expect(foreignText).toContain(aliceToken!);
    expect(foreignText).not.toContain(ALICE);
  });

  it("does not disturb the foreground mapping when a background request is refused", async () => {
    const call = await arm();
    const primary = prepared("session-1", `owner ${KEY}`);
    await call("session:context")(primary);
    const mask = tokensIn(JSON.stringify(primary))[0];
    expect(mask).toBeDefined();

    const badTitle = {
      sessionID: "session-1",
      kind: "title",
      request: new Request(ENDPOINT, { method: "POST", body: `{"messages":[${KEY}` }),
    };
    await expect(call("session:http.request")(badTitle)).rejects.toThrow("LeakShield");
    // The refused request is not rewritten; the host must keep it off the wire.
    expect(await badTitle.request.clone().text()).toContain(KEY);

    const foreground = { sessionID: "session-1", kind: "primary", request: chatRequest(`again ${KEY}`) };
    await call("session:http.request")(foreground);
    const body = await foreground.request.clone().text();
    expect(body).not.toContain(KEY);
    expect(tokensIn(body)).toEqual([mask]);

    const retry = { sessionID: "session-1", kind: "title", request: chatRequest(`retry ${KEY}`) };
    await call("session:http.request")(retry);
    const retryBody = await retry.request.clone().text();
    expect(retryBody).not.toContain(KEY);
    expect(tokensIn(retryBody)).toEqual([mask]);
  });
});
