import { describe, expect, it } from "vitest";
import { GuardConfigSchema } from "../src/config/loader.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import type { GuardConfig } from "../src/types.js";

const CANARY = "METADATA_CANARY";
const KEY = "sk-QwertyuiopAsdfghjklZx";
const MARKER = "[SGP2:PII_EMAIL-abcd-efgh-ijkl]";
const body = { model: "stub-model", messages: [{ role: "user", content: "safe" }] };

function config(url = false): GuardConfig {
  return GuardConfigSchema.parse({
    nda_keywords: [CANARY, "TENANT%2FPRIVATE"],
    private_domains: ["private.example.test"],
    custom_rules: [{ description: "synthetic custom secret", pattern: "CUSTOM_METADATA_VALUE" }],
    settings: { encoding_depth: 1, rule_overrides: { url } },
  });
}

interface Boundary {
  send(request: Request): Promise<{ refused: boolean; request?: Request }>;
  handshake?(url: string, headers: Record<string, string>): Promise<boolean>;
  dispose(): Promise<void> | void;
}

async function boundary(adapter: "pi" | "opencode" | "claude", cfg: GuardConfig): Promise<Boundary> {
  let sent: Request | undefined;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    sent = input as Request;
    return Response.json({});
  }) as typeof fetch;
  if (adapter === "pi") {
    const guard = createPiGuard({ config: cfg, fetchImpl });
    guard.setSession("metadata-session");
    guard.setModel({ api: "anthropic-messages", provider: "stub", id: "stub-model", baseUrl: "https://api.example.test" });
    return {
      async send(request) {
        sent = undefined;
        const response = await guard.handle(request);
        return { refused: response.status === 400 && sent === undefined, request: sent };
      },
      dispose() {},
    };
  }
  if (adapter === "claude") {
    const proxy = createClaudeCodeProxy({ config: cfg, fetch: fetchImpl, log: () => {} });
    return {
      async send(request) {
        sent = undefined;
        const response = await proxy.handle(request);
        return { refused: response.status === 400 && sent === undefined, request: sent };
      },
      dispose: () => proxy.dispose(),
    };
  }
  const hooks = new Map<string, (event: unknown) => unknown>();
  const register = (domain: string) => async (name: string, callback: (event: unknown) => unknown) => {
    hooks.set(`${domain}:${name}`, callback);
    return { dispose: async () => {} };
  };
  const guard = createTransparentSessionGuard(cfg);
  await guard.setup({
    session: { hook: register("session") },
    tool: { hook: register("tool") },
    aisdk: { hook: register("aisdk") },
  } as never);
  return {
    async handshake(url, headers) {
      try {
        await hooks.get("session:experimental.ws.handshake")!({
          sessionID: "metadata-session", kind: "primary",
          model: { providerID: "stub", id: "stub-model" }, url, headers,
        });
        return true;
      } catch { return false; }
    },
    async send(request) {
      const event = { sessionID: "metadata-session", request };
      try {
        await hooks.get("session:http.request")!(event);
        return { refused: false, request: event.request };
      } catch {
        return { refused: true };
      }
    },
    dispose: () => guard.dispose(),
  };
}

function request(path = "/v1/messages", headers: Record<string, string> = {}, content = body): Request {
  return new Request(`https://api.example.test${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(content),
  });
}

// Synthetic requests only: fake fetches record dispatch, no port or provider is used.
describe.each(["pi", "opencode", "claude"] as const)("%s transport metadata", (adapter) => {
  it.each([false, true])("refuses raw and percent-encoded sensitive paths (url=%s)", async (url) => {
    const guard = await boundary(adapter, config(url));
    try {
      for (const value of [CANARY, CANARY.replace("M", "%4D"), KEY, "TENANT%2FPRIVATE"]) {
        const result = await guard.send(request(`/${value}/v1/messages`));
        expect(result.refused).toBe(true);
        expect(result.request).toBeUndefined();
      }
      expect((await guard.send(request("/tenant%20name/v1/messages"))).refused).toBe(false);
    } finally { await guard.dispose(); }
  });

  it.each([false, true])("refuses escaped configured values in raw query names and values (url=%s)", async (url) => {
    const guard = await boundary(adapter, config(url));
    try {
      for (const query of ["context=TENANT%2FPRIVATE", "TENANT%2FPRIVATE=1", "TENANT%2FPRIVATE", "a=1&context=x=TENANT%2FPRIVATE"]) {
        const result = await guard.send(request(`/v1/messages?${query}`));
        expect(result.refused).toBe(true);
        expect(result.request).toBeUndefined();
      }
      for (const query of ["beta=true", "context=a%20b+c%2Fd"]) {
        expect((await guard.send(request(`/v1/messages?${query}`))).refused).toBe(false);
      }
      // The Claude Code proxy refuses any placeholder in a URL; the shared core accepts a clean one.
      const refusesMarkers = adapter === "claude";
      for (const path of [
        `/v1/messages?context=${MARKER}`,
        `/v1/messages?context=${encodeURIComponent(MARKER)}`,
        `/${encodeURIComponent(MARKER)}/v1/messages`,
      ]) {
        expect((await guard.send(request(path))).refused).toBe(refusesMarkers);
      }
    } finally { await guard.dispose(); }
  });

  it("refuses paths with malformed percent-encoding", async () => {
    const guard = await boundary(adapter, config());
    try {
      for (const segment of ["bad%ZZ", "bad%C3%28", "bad%"]) {
        const result = await guard.send(request(`/${segment}/v1/messages`));
        expect(result.refused).toBe(true);
        expect(result.request).toBeUndefined();
      }
    } finally { await guard.dispose(); }
  });

  it.each([false, true])("checks header names even when values hold literal placeholders (url=%s)", async (url) => {
    const guard = await boundary(adapter, config(url));
    try {
      const result = await guard.send(request("/v1/messages", { [CANARY]: MARKER }));
      expect(result.refused).toBe(true);
      expect(result.request).toBeUndefined();
      const safe = await guard.send(request("/v1/messages", { "x-context": MARKER, authorization: CANARY }));
      expect(safe.refused).toBe(false);
      expect(safe.request?.headers.get("authorization")).toBe(CANARY);
      expect(safe.request?.headers.get("x-context")).toBe(MARKER);
    } finally { await guard.dispose(); }
  });
});

it("refuses escaped configured values on Claude Code body-less requests", async () => {
  const guard = await boundary("claude", config());
  try {
    for (const path of ["/v1/models/TENANT%2FPRIVATE", "/v1/models?context=TENANT%2FPRIVATE"]) {
      const result = await guard.send(new Request(`https://api.example.test${path}`));
      expect(result.refused).toBe(true);
      expect(result.request).toBeUndefined();
    }
    expect((await guard.send(new Request("https://api.example.test/v1/models?limit=10"))).refused).toBe(false);
  } finally { await guard.dispose(); }
});

describe.each(["pi", "opencode"] as const)("%s URL rule exemption", (adapter) => {
  it.each(["chat/completions", "messages", "responses"])("checks the path on the %s protocol", async (route) => {
    const guard = await boundary(adapter, config());
    const content = route === "responses" ? { model: "stub-model", input: "safe" } : body;
    try {
      expect((await guard.send(new Request(`https://api.example.test/${CANARY}/v1/${route}`, {
        method: "POST", body: JSON.stringify(content),
      }))).refused).toBe(true);
      expect((await guard.send(new Request(`https://api.example.test/v1/${route}`, {
        method: "POST", body: JSON.stringify(content),
      }))).refused).toBe(false);
    } finally { await guard.dispose(); }
  });

  it.each([false, true])("keeps other detectors active inside URL-valued metadata (url=%s)", async (url) => {
    const guard = await boundary(adapter, config(url));
    try {
      for (const value of [CANARY, KEY, "private.example.test", "CUSTOM_METADATA_VALUE"]) {
        const metadata = `https://context.example.test/${value}`;
        for (const input of [
          request(`/v1/messages?context=${encodeURIComponent(metadata)}`),
          request("/v1/messages", { "x-context": metadata }),
        ]) {
          const result = await guard.send(input);
          expect(result.refused).toBe(true);
          expect(result.request).toBeUndefined();
        }
      }
    } finally { await guard.dispose(); }
  });

  it("preserves safe transport URLs while masking body URLs when opted in", async () => {
    const guard = await boundary(adapter, config(true));
    try {
      const metadata = "https://context.example.test/ref";
      const result = await guard.send(request(
        `/v1/messages?context=${encodeURIComponent(metadata)}`,
        { "x-context": metadata },
        { ...body, messages: [{ role: "user", content: "see https://body.example.test/ref" }] },
      ));
      expect(result.refused).toBe(false);
      expect(result.request?.headers.get("x-context")).toBe(metadata);
      expect(new URL(result.request!.url).searchParams.get("context")).toBe(metadata);
      expect(await result.request!.text()).not.toContain("body.example.test");
    } finally { await guard.dispose(); }
  });
});

it.each([false, true])("checks WebSocket handshake paths and header names (url=%s)", async (url) => {
  const guard = await boundary("opencode", config(url));
  try {
    expect(await guard.handshake!(`wss://api.example.test/${CANARY}/v1/responses`, {})).toBe(false);
    expect(await guard.handshake!("wss://api.example.test/v1/responses", { [CANARY]: MARKER })).toBe(false);
    expect(await guard.handshake!("wss://api.example.test/TENANT%2FPRIVATE/v1/responses", {})).toBe(false);
    expect(await guard.handshake!("wss://api.example.test/v1/responses?context=TENANT%2FPRIVATE", {})).toBe(false);
    expect(await guard.handshake!("wss://api.example.test/bad%ZZ/v1/responses", {})).toBe(false);
    expect(await guard.handshake!("wss://api.example.test/v1/responses", { "x-context": MARKER })).toBe(true);
  } finally { await guard.dispose(); }
});

it("transport checks retain session ownership and content checks retain the opt-in URL rule", () => {
  const service = createPseudonymizer(config(true));
  if (!service.ok) throw new Error("could not construct synthetic guard");
  const masked = service.protectTextForModel("owner", CANARY);
  if (!masked.ok) throw new Error("could not mask synthetic canary");
  const metadata = `https://context.example.test/${masked.text}`;
  expect(service.isTextSafe("https://context.example.test/ref")).toBe(false);
  expect(service.isTextSafe("https://context.example.test/ref", "transport")).toBe(true);
  expect(service.isStructuralIdentifierSafe("owner", metadata, "transport")).toBe(true);
  expect(service.restoreText("owner", masked.text)).toEqual({ ok: true, text: CANARY });
  expect(service.restoreText("other", masked.text)).toEqual({ ok: false, reason: "unknown_token" });
  expect(service.isStructuralIdentifierSafe("owner", `[SGP2:${CANARY}-abcd-efgh-ijkl]`, "transport")).toBe(false);
  expect(service.isStructuralIdentifierSafe("owner", `${metadata}/${CANARY}`, "transport")).toBe(false);
});
