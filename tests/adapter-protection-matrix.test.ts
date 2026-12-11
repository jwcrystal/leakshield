// Drive the same Anthropic wire payload through each production adapter boundary.
import { describe, expect, it } from "vitest";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { loadConfig } from "../src/config/loader.js";
import {
  CANARIES as canaries,
  COMBINED as combined,
  ENDPOINT as endpoint,
  TOKEN_PATTERN as tokenPattern,
  modelRequest,
  recordingProvider,
} from "./support/protection-fixtures.js";

const config = {
  ...loadConfig(undefined, process.cwd()),
  nda_keywords: [...canaries],
  private_domains: [],
  custom_rules: [],
};

function request(sessionID: string, text: string, url = endpoint, malformed = false) {
  return modelRequest(sessionID, text, { url, malformed });
}

type Provider = ReturnType<typeof recordingProvider>;
type Send = (sessionID: string, text: string, kind?: "primary" | "compaction" | "malformed") => Promise<Response>;

const adapters: Record<string, (provider: Provider) => Promise<{ send: Send; dispose?: () => void | Promise<void> }>> = {
  "Claude Code proxy": async (provider) => {
    const proxy = createClaudeCodeProxy({ config, fetch: provider.fetch, log: () => {} });
    return {
      send: (sessionID, text, kind) => proxy.handle(request(sessionID, text, "http://127.0.0.1/v1/messages", kind === "malformed")),
      dispose: () => proxy.dispose(),
    };
  },
  "OpenCode HTTP hooks": async (provider) => {
    const hooks = new Map<string, (event: unknown) => unknown>();
    const hookFor = (domain: string) => async (name: string, callback: (event: unknown) => unknown) => {
      hooks.set(`${domain}:${name}`, callback);
      return { dispose: () => {} };
    };
    const guard = createTransparentSessionGuard(config);
    await guard.setup({
      session: { hook: hookFor("session") },
      aisdk: { hook: hookFor("aisdk") },
      tool: { hook: hookFor("tool") },
    } as never);
    const onRequest = hooks.get("session:http.request")!;
    const onResponse = hooks.get("session:http.response")!;
    return {
      send: async (sessionID, text, kind = "primary") => {
        const event = {
          sessionID,
          kind: kind === "compaction" ? kind : "primary",
          request: request(sessionID, text, endpoint, kind === "malformed"),
        };
        try {
          await onRequest(event);
        } catch (error) {
          if (kind !== "malformed") throw error;
          return new Response(null, { status: 400 });
        }
        const reply = { ...event, response: await provider.fetch(event.request) };
        await onResponse(reply);
        return reply.response;
      },
      dispose: () => guard.dispose(),
    };
  },
  "Pi fetch boundary": async (provider) => {
    const guard = createPiGuard({ config, fetchImpl: provider.fetch });
    guard.setModel({ api: "anthropic-messages", provider: "anthropic", id: "claude-test", baseUrl: "https://api.anthropic.com" });
    return {
      send: (sessionID, text, kind) => {
        guard.setSession(sessionID);
        return guard.handle(request(sessionID, text, endpoint, kind === "malformed"));
      },
    };
  },
};

async function replyText(response: Response) {
  expect(response.status).toBe(200);
  return (await response.json()).content[0].text;
}

describe.each(Object.entries(adapters))("%s protection matrix", (_name, createAdapter) => {
  it("keeps canaries masked across turns, summary requests, retry attempts and a session switch", async () => {
    const provider = recordingProvider();
    const { send, dispose } = await createAdapter(provider);

    try {
      expect(await replyText(await send("session-a", combined))).toBe(combined);
      expect(await replyText(await send("session-a", combined))).toBe(combined);

      // Synthetic summary-shaped request; host scheduling is covered by E2E.
      const summary = "Summarize the previous turns about " + combined;
      const summaryReply = await replyText(await send("session-a", summary, "compaction"));
      expect(summaryReply).toBe(combined);

      const followUp = "Continue from the summary about " + summaryReply;
      provider.failNext();
      const failure = await send("session-a", followUp);
      expect(failure.status).toBe(500);
      await failure.text();
      expect(await replyText(await send("session-a", followUp))).toBe(combined);

      const originalTokens = provider.sent[0].match(tokenPattern);
      expect(originalTokens).toHaveLength(canaries.length);
      expect(new Set(originalTokens).size).toBe(canaries.length);

      provider.replyWith(originalTokens!.join(" and "));
      const foreignReply = await replyText(await send("session-b", combined));
      for (const canary of canaries) expect(foreignReply).not.toContain(canary);
      expect(await replyText(await send("session-b", combined))).toBe(combined);

      const refused = await send("session-b", combined, "malformed");
      expect(refused.ok).toBe(false);
      await refused.text();
      expect(provider.sent).toHaveLength(7);
      for (const body of provider.sent) {
        for (const canary of canaries) expect(body).not.toContain(canary);
        expect(body.match(tokenPattern)).toHaveLength(canaries.length);
      }
      for (const body of provider.sent.slice(0, 5)) expect(body.match(tokenPattern)).toEqual(originalTokens);
      expect(provider.sent[5].match(tokenPattern)).not.toEqual(originalTokens);
      expect(provider.sent[6].match(tokenPattern)).toEqual(provider.sent[5].match(tokenPattern));
    } finally {
      await dispose?.();
    }
  });
});
