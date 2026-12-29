/**
 * Cross-adapter L1 contract: the same synthetic secrets and the same recording
 * upstream drive every production boundary. Host-specific semantics (OpenCode
 * request kinds, branch deletion) stay in their own suites; this file only
 * asserts what all three adapters must do identically.
 */
import { describe, expect, it } from "vitest";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { loadConfig } from "../src/config/loader.js";
import type { GuardConfig } from "../src/types.js";
import {
  CANARIES,
  COMBINED,
  ENDPOINT,
  TOKEN_PATTERN,
  invalidConfig,
  modelRequest,
  recordingProvider,
  type RecordingProvider,
} from "./support/protection-fixtures.js";

const config: GuardConfig = {
  ...loadConfig(undefined, process.cwd()),
  nda_keywords: [...CANARIES],
  private_domains: [],
  custom_rules: [],
};

interface AttemptOptions {
  session?: string;
  signal?: AbortSignal;
  url?: string;
}

interface Outcome {
  status: number;
  body?: string;
  error?: unknown;
}

interface Boundary {
  attempt(text: string, options?: AttemptOptions): Promise<Outcome>;
  readonly sent: string[];
  dispose?(): void | Promise<void>;
}

type BoundaryFactory = (provider: RecordingProvider, guardConfig: GuardConfig) => Promise<Boundary>;

const boundaries: Record<string, BoundaryFactory> = {
  "Claude Code proxy": async (provider, guardConfig) => {
    const proxy = createClaudeCodeProxy({ config: guardConfig, fetch: provider.fetch, log: () => {} });
    return {
      attempt: async (text, options = {}) => {
        try {
          const response = await proxy.handle(
            modelRequest(options.session ?? "s", text, {
              url: options.url ?? "http://127.0.0.1:8787/v1/messages",
              signal: options.signal,
            }),
            options.signal,
          );
          return { status: response.status, body: await response.text() };
        } catch (error) {
          return { status: 0, error };
        }
      },
      sent: provider.sent,
      dispose: () => proxy.dispose(),
    };
  },
  "OpenCode wire hooks": async (provider, guardConfig) => {
    const hooks = new Map<string, (event: unknown) => unknown>();
    const hookFor = (domain: string) => async (name: string, callback: (event: unknown) => unknown) => {
      hooks.set(`${domain}:${name}`, callback);
      return { dispose: () => {} };
    };
    const guard = createTransparentSessionGuard(guardConfig);
    await guard.setup({
      session: { hook: hookFor("session") },
      aisdk: { hook: hookFor("aisdk") },
      tool: { hook: hookFor("tool") },
    } as never);
    const onRequest = hooks.get("session:http.request")!;
    const onResponse = hooks.get("session:http.response")!;
    return {
      attempt: async (text, options = {}) => {
        const event = {
          sessionID: options.session ?? "s",
          kind: "primary",
          request: modelRequest(options.session ?? "s", text, {
            url: options.url ?? ENDPOINT,
            signal: options.signal,
          }),
        };
        try {
          await onRequest(event);
        } catch (error) {
          return { status: 0, error };
        }
        try {
          const reply = { ...event, response: await provider.fetch(event.request) };
          await onResponse(reply);
          return { status: reply.response.status, body: await reply.response.clone().text() };
        } catch (error) {
          return { status: 0, error };
        }
      },
      sent: provider.sent,
      dispose: () => guard.dispose(),
    };
  },
  "Pi fetch boundary": async (provider, guardConfig) => {
    const guard = createPiGuard({ config: guardConfig, fetchImpl: provider.fetch });
    guard.setModel({
      api: "anthropic-messages",
      provider: "anthropic",
      id: "claude-test",
      baseUrl: "https://api.anthropic.com",
    });
    return {
      attempt: async (text, options = {}) => {
        guard.setSession(options.session ?? "s");
        try {
          const response = await guard.handle(
            modelRequest(options.session ?? "s", text, {
              url: options.url ?? ENDPOINT,
              signal: options.signal,
            }),
          );
          return { status: response.status, body: await response.text() };
        } catch (error) {
          return { status: 0, error };
        }
      },
      sent: provider.sent,
    };
  },
};

// Each adapter's own "outside the protected route" shape: a Claude Code
// non-Messages endpoint, an OpenCode unknown provider route, and a pi POST on
// an unprotected provider route.
const UNKNOWN_ROUTES: Record<string, string> = {
  "Claude Code proxy": "http://127.0.0.1:8787/v1/complete",
  "OpenCode wire hooks": "https://gateway.example/alpha/generate",
  "Pi fetch boundary": "https://api.anthropic.com/v1/embeddings",
};

function containsCanary(text: string): boolean {
  return CANARIES.some((canary) => text.includes(canary));
}

function tokensOf(text: string): string[] {
  return text.match(TOKEN_PATTERN) ?? [];
}

async function waitForSent(provider: RecordingProvider, count: number): Promise<void> {
  for (let i = 0; i < 200 && provider.sent.length < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(provider.sent.length).toBe(count);
}

describe.each(Object.entries(boundaries))("%s L1 boundary contract", (name, createBoundary) => {
  it("masks concurrent requests and keeps the session mapping stable", async () => {
    const provider = recordingProvider();
    const boundary = await createBoundary(provider, config);
    try {
      const MARKER_ONE = "marker-one";
      const MARKER_TWO = "marker-two";
      const [first, second] = await Promise.all([
        boundary.attempt(`${MARKER_ONE} ${CANARIES[0]}`, { session: "shared" }),
        boundary.attempt(`${MARKER_TWO} ${CANARIES[1]}`, { session: "shared" }),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body).toContain(CANARIES[0]);
      expect(first.body).not.toContain(CANARIES[1]);
      expect(second.body).toContain(CANARIES[1]);
      expect(second.body).not.toContain(CANARIES[0]);

      expect(provider.sent).toHaveLength(2);
      for (const body of provider.sent) {
        expect(containsCanary(body)).toBe(false);
        expect(tokensOf(body)).toHaveLength(1);
      }

      // A second turn with the same values must reuse each value's own
      // placeholder. Locate bodies by a non-secret marker instead of recording
      // order, then compare each marker's token across rounds.
      const tokenForMarker = (bodies: string[], marker: string): string => {
        const matching = bodies.filter((body) => body.includes(marker));
        expect(matching).toHaveLength(1);
        const tokens = tokensOf(matching[0]);
        expect(tokens).toHaveLength(1);
        return tokens[0];
      };
      const firstRound = provider.sent.slice(0, 2);
      const [againFirst, againSecond] = await Promise.all([
        boundary.attempt(`${MARKER_ONE} ${CANARIES[0]}`, { session: "shared" }),
        boundary.attempt(`${MARKER_TWO} ${CANARIES[1]}`, { session: "shared" }),
      ]);
      expect(againFirst.status).toBe(200);
      expect(againSecond.status).toBe(200);
      expect(againFirst.body).toContain(CANARIES[0]);
      expect(againSecond.body).toContain(CANARIES[1]);
      expect(provider.sent).toHaveLength(4);
      const secondRound = provider.sent.slice(2);
      expect(tokenForMarker(secondRound, MARKER_ONE)).toBe(tokenForMarker(firstRound, MARKER_ONE));
      expect(tokenForMarker(secondRound, MARKER_TWO)).toBe(tokenForMarker(firstRound, MARKER_TWO));
    } finally {
      await boundary.dispose?.();
    }
  });

  it("keeps a cancelled attempt masked and re-protects the retry while it is still pending", async () => {
    const provider = recordingProvider();
    const boundary = await createBoundary(provider, config);
    // The controller lives outside the try so cleanup can abort the upstream
    // wait even when an assertion fails before the retry starts.
    const controller = new AbortController();
    let releaseAbort: (() => void) | undefined;
    let pending: Promise<Outcome> | undefined;
    try {
      releaseAbort = provider.holdNextAbort();
      provider.abortNext(controller.signal);
      let cancelledSettled = false;
      pending = boundary.attempt(COMBINED, { session: "shared", signal: controller.signal })
        .finally(() => { cancelledSettled = true; });
      await waitForSent(provider, 1);
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cancelledSettled).toBe(false);

      // The retry runs while the cancelled attempt is still held by the
      // upstream, so this is the actual race the checklist asks for.
      const retry = await boundary.attempt(COMBINED, { session: "shared" });
      expect(retry.status).toBe(200);
      expect(provider.sent).toHaveLength(2);
      expect(containsCanary(provider.sent[1])).toBe(false);
      expect(retry.body).toContain(COMBINED);
      expect(tokensOf(provider.sent[1])).toEqual(tokensOf(provider.sent[0]));
      expect(cancelledSettled).toBe(false);

      releaseAbort();
      releaseAbort = undefined;
      const cancelled = await pending;
      pending = undefined;
      expect(cancelled.status === 0 || cancelled.status >= 400).toBe(true);
      expect(containsCanary(provider.sent[0])).toBe(false);
    } finally {
      // A failing assertion before the release would otherwise leave the
      // provider waiting for the abort signal and the held gate pending.
      controller.abort();
      releaseAbort?.();
      await pending?.catch(() => undefined);
      await boundary.dispose?.();
    }
  });

  it("fails closed with zero upstream requests when the core cannot initialize", async () => {
    const provider = recordingProvider();
    const broken = await createBoundary(provider, invalidConfig(config));
    try {
      const outcome = await broken.attempt(COMBINED);
      expect(provider.sent).toHaveLength(0);
      expect(outcome.status === 0 || outcome.status >= 400).toBe(true);
      expect(outcome.body ?? "").not.toContain(CANARIES[0]);
    } finally {
      await broken.dispose?.();
    }
  });

  it("refuses an unprotected route with zero upstream requests", async () => {
    const provider = recordingProvider();
    const boundary = await createBoundary(provider, config);
    try {
      const outcome = await boundary.attempt(COMBINED, { url: UNKNOWN_ROUTES[name] });
      expect(provider.sent).toHaveLength(0);
      expect(outcome.status === 0 || outcome.status >= 400).toBe(true);
    } finally {
      await boundary.dispose?.();
    }
  });
});
