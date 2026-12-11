/**
 * P1 regression: branch and subagent isolation.
 *
 * A subagent or a separate branch session must not inherit another session's
 * mapping implicitly. The only authorized continuity is an explicit
 * same-session hydration (the opt-in encrypted store), and releasing one
 * session must not clear another.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  createTransparentSessionGuard,
  type GuardPersistenceOptions,
} from "../src/adapters/opencode/transparent.js";
import { InMemoryMappingKeyProvider } from "../src/decision/mapping-store.js";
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

const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const TOKEN_RE = /\[SGP1:[0-9a-f]{32}-\d{8,12}\]|\[SGP2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/g;
const ENDPOINT = "https://provider.example.com/v1/chat/completions";

const tempRoot = mkdtempSync(join(tmpdir(), "sgp-branch-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const guards: Array<ReturnType<typeof createTransparentSessionGuard>> = [];
afterEach(async () => {
  while (guards.length > 0) await guards.pop()!.dispose();
});

interface EventStream {
  subscribe(options: { signal: AbortSignal }): AsyncIterable<{ type: string; data: { sessionID: string } }>;
  publish(sessionID: string): Promise<void>;
}

function eventStream(): EventStream {
  const queue: Array<{ type: string; data: { sessionID: string } }> = [];
  let wake: (() => void) | undefined;
  return {
    async *subscribe(options) {
      const onAbort = () => wake?.();
      options.signal.addEventListener("abort", onAbort);
      try {
        while (!options.signal.aborted) {
          if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          if (options.signal.aborted) break;
          while (queue.length > 0) yield queue.shift()!;
        }
      } finally {
        options.signal.removeEventListener("abort", onAbort);
      }
    },
    async publish(sessionID: string) {
      queue.push({ type: "session.deleted", data: { sessionID } });
      wake?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

type Hook = (event: unknown) => Promise<unknown> | unknown;

interface Harness {
  call: (name: string) => Hook;
  guard: ReturnType<typeof createTransparentSessionGuard>;
}

async function arm(
  events?: EventStream,
  persistence?: GuardPersistenceOptions,
): Promise<Harness> {
  const hooks = new Map<string, Hook>();
  const hookFor = (domain: string) => async (name: string, callback: unknown) => {
    hooks.set(`${domain}:${name}`, callback as Hook);
    return { dispose: async () => undefined };
  };
  const guard = createTransparentSessionGuard(baseConfig, "block", true, persistence);
  guards.push(guard);
  await guard.setup({
    session: { hook: hookFor("session") },
    tool: { hook: hookFor("tool") },
    aisdk: { hook: hookFor("aisdk") },
    ...(events ? { event: events } : {}),
  } as never);
  return {
    guard,
    call: (name: string) => {
      const hit = hooks.get(name);
      if (hit === undefined) throw new Error(`missing hook ${name}`);
      return async (event: unknown) => hit(event);
    },
  };
}

function contextEvent(sessionID: string, text: string): Record<string, unknown> {
  return {
    sessionID,
    model: { providerID: "openai", id: "gpt-test" },
    system: [{ type: "text", text }],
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

async function exchanged(
  call: (name: string) => Hook,
  sessionID: string,
  replyContent: string,
): Promise<Response> {
  const request = { sessionID, kind: "primary", request: chatRequest("ordinary text") };
  await call("session:http.request")(request);
  const reply = { ...request, response: chatReply(replyContent) };
  await call("session:http.response")(reply);
  return reply.response;
}

function persistenceAt(name: string): GuardPersistenceOptions {
  return {
    ttlDays: 1,
    path: join(tempRoot, `${name}.db`),
    keyFile: false,
    keyProvider: new InMemoryMappingKeyProvider(Buffer.alloc(32, 0x3c)),
  };
}

describe("branch and subagent isolation", () => {
  it("does not inherit a parent mapping in a subagent session", async () => {
    const { call } = await arm();
    const parent = contextEvent("parent", ALICE);
    await call("session:context")(parent);
    const parentToken = uniqueToken(JSON.stringify(parent));

    const child: Record<string, unknown> = {
      sessionID: "child",
      model: { providerID: "openai", id: "gpt-test" },
      system: [{ type: "text", text: `parent history: ${parentToken}` }],
      messages: [{ id: "msg-child", role: "user", content: [{ type: "text", text: BOB }] }],
      options: {},
    };
    await call("session:context")(child);
    const childText = JSON.stringify(child);
    expect(childText).not.toContain(BOB);
    expect(childText).toContain(parentToken);
    expect(childText).not.toContain(ALICE);
    const childToken = tokensIn(childText).find((token) => token !== parentToken);
    expect(childToken).toBeDefined();
    expect(childToken).not.toBe(parentToken);

    // The parent keeps its own mapping; the child's placeholder is unknown here.
    const parentReply = await exchanged(call, "parent", `${parentToken} ${childToken}`);
    const parentText = await parentReply.clone().text();
    expect(parentText).toContain(ALICE);
    expect(parentText).toContain(childToken);
    expect(parentText).not.toContain(BOB);

    // A parent placeholder quoted in the child stays literal.
    const childReply = await exchanged(call, "child", `${parentToken} ${BOB}`);
    const childReplyText = await childReply.clone().text();
    expect(childReplyText).toContain(parentToken);
    expect(childReplyText).not.toContain(ALICE);
  });

  it("keeps the parent mapping when the subagent session is deleted", async () => {
    const events = eventStream();
    const { call } = await arm(events);
    const parent = contextEvent("parent", ALICE);
    await call("session:context")(parent);
    const parentToken = uniqueToken(JSON.stringify(parent));
    const child = contextEvent("child", BOB);
    await call("session:context")(child);
    const childToken = uniqueToken(JSON.stringify(child));

    await events.publish("child");

    const afterChildDelete = await exchanged(call, "child", childToken);
    expect(await afterChildDelete.clone().text()).toContain(childToken);

    const afterParent = await exchanged(call, "parent", parentToken);
    expect(await afterParent.clone().text()).toContain(ALICE);
  });

  it("hydrates only the exact session authorized by the persisted store", async () => {
    const persistence = persistenceAt("restart");
    const first = await arm(undefined, persistence);
    const parent = contextEvent("parent", ALICE);
    await first.call("session:context")(parent);
    const parentToken = uniqueToken(JSON.stringify(parent));
    await first.guard.dispose();
    guards.splice(guards.indexOf(first.guard), 1);

    const second = await arm(undefined, persistence);

    // A different session gets no parent mapping from the store: its own
    // outbound text keeps the parent placeholder literal, and a child reply
    // quoting that placeholder must not restore the parent original.
    const child = contextEvent("child", `history ${parentToken} and ${BOB}`);
    await second.call("session:context")(child);
    const childText = JSON.stringify(child);
    expect(childText).toContain(parentToken);
    expect(childText).not.toContain(ALICE);
    expect(childText).not.toContain(BOB);
    const childReply = await exchanged(second.call, "child", parentToken);
    const childReplyText = await childReply.clone().text();
    expect(childReplyText).toContain(parentToken);
    expect(childReplyText).not.toContain(ALICE);

    // The exact session is hydrated and can restore its own placeholder.
    const resumed = contextEvent("parent", `resume ${parentToken}`);
    await second.call("session:context")(resumed);
    expect(JSON.stringify(resumed)).toContain(parentToken);
    const reply = await exchanged(second.call, "parent", parentToken);
    expect(await reply.clone().text()).toContain(ALICE);

    // Hydrating the parent did not authorize the child: the child still keeps
    // the parent placeholder literal in a later reply.
    const childAfterParent = await exchanged(second.call, "child", parentToken);
    const childAfterParentText = await childAfterParent.clone().text();
    expect(childAfterParentText).toContain(parentToken);
    expect(childAfterParentText).not.toContain(ALICE);
  });
});
