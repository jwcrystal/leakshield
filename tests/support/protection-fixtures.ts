/**
 * Shared fixtures for the cross-adapter protection matrix.
 *
 * Every adapter must be judged with the same synthetic values and the same
 * recording upstream, so "masked" and "forwarded" mean the same thing in each
 * suite. Nothing here is real: the canaries are reserved words and the
 * provider is an in-process stub.
 */
import type { GuardConfig } from "../../src/types.js";

export const CANARIES = ["LEAKSHIELD_MATRIX_PROJECT", "LEAKSHIELD_MATRIX_CUSTOMER"] as const;
export const COMBINED = CANARIES.join(" and ");
export const ENDPOINT = "https://api.anthropic.com/v1/messages";
export const TOKEN_PATTERN = /\[SGP2:[A-Z_]+-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/g;

export function payload(text: string): Record<string, unknown> {
  return {
    model: "claude-test",
    max_tokens: 64,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

export interface RequestOptions {
  url?: string;
  malformed?: boolean;
  signal?: AbortSignal;
}

export function modelRequest(sessionID: string, text: string, options: RequestOptions = {}): Request {
  const url = options.url ?? ENDPOINT;
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-claude-code-session-id": sessionID,
      "x-api-key": "synthetic-fixture",
    },
    body: options.malformed ? `{"messages":[${text}` : JSON.stringify(payload(text)),
    signal: options.signal,
  });
}

/**
 * Records exactly what would have reached a provider. `abortNext` makes the
 * next request wait for its cancellation signal and then reject; `holdNextAbort`
 * additionally keeps that rejection pending until the test releases it, so a
 * retry can genuinely overlap the cancelled attempt.
 */
export function recordingProvider(options: { echo?: boolean } = {}) {
  const sent: string[] = [];
  let nextStatus = 200;
  let reply: string | undefined;
  let abortedOnce: AbortSignal | undefined;
  let heldAbort: Promise<void> | undefined;
  const fetchImpl = (async (input: Request, init?: RequestInit) => {
    const body = await input.clone().text();
    sent.push(body);
    const signal = init?.signal ?? input.signal;
    if (abortedOnce !== undefined) {
      abortedOnce = undefined;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const gate = heldAbort;
      heldAbort = undefined;
      if (gate !== undefined) await gate;
      throw new DOMException("synthetic cancellation", "AbortError");
    }
    const status = nextStatus;
    nextStatus = 200;
    if (status !== 200) return Response.json({ error: "synthetic failure" }, { status });
    const content = reply ?? (options.echo === false ? "" : (body.match(TOKEN_PATTERN) ?? []).join(" and "));
    reply = undefined;
    return Response.json({
      id: "msg_matrix",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: content }],
    });
  }) as typeof fetch;
  return {
    sent,
    fetch: fetchImpl,
    failNext: () => { nextStatus = 500; },
    replyWith: (text: string) => { reply = text; },
    abortNext: (signal: AbortSignal) => { abortedOnce = signal; },
    /** Holds the next aborted attempt's rejection until the returned release runs. */
    holdNextAbort: () => {
      let release!: () => void;
      heldAbort = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
  };
}

export type RecordingProvider = ReturnType<typeof recordingProvider>;

/** A config whose core cannot be built: the guard must fail closed. */
export function invalidConfig(valid: GuardConfig): GuardConfig {
  return { ...valid, settings: { ...valid.settings, max_chars: 0 } };
}
