import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { loadConfig } from "../src/config/loader.js";

const LEAK_WORD = "leakshield-canary-word";
const TOKEN_PREFIX = "[SGP" + "2:";
const config = { ...loadConfig(undefined, process.cwd()), nda_keywords: [LEAK_WORD], private_domains: [], custom_rules: [] };
const routes = [
  { api: "openai-completions", path: "/v1/chat/completions", body: { model: "stub", messages: [{ role: "user", content: `中文 ${LEAK_WORD}` }] } },
  { api: "anthropic-messages", path: "/v1/messages", body: { model: "stub", max_tokens: 8, messages: [{ role: "user", content: `中文 ${LEAK_WORD}` }] } },
  { api: "openai-responses", path: "/v1/responses", body: { model: "stub", input: `中文 ${LEAK_WORD}` } },
];
const zstdCompress = (zlib as unknown as { zstdCompressSync?: (body: Buffer) => Buffer }).zstdCompressSync;

interface Received {
  readonly body: string;
  readonly encoding: string | undefined;
  readonly length: string | undefined;
}

/** Real native fetch against a loopback capture server; synthetic data only. */
async function sendToCapture(
  api: string,
  path: string,
  request: Request,
  fetchImpl?: typeof fetch,
  guardConfig: typeof config = config,
): Promise<{ response: Response; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push({
      body: Buffer.concat(chunks).toString("utf8"),
      encoding: req.headers["content-encoding"],
      length: req.headers["content-length"],
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing loopback address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const guard = createPiGuard({
      config: guardConfig,
      fetchImpl: (fetchImpl ?? fetch) as typeof fetch,
    });
    guard.setSession("encoding-test");
    guard.setModel({ api, provider: "stub", id: "stub", baseUrl });
    const response = await guard.handle(new Request(`${baseUrl}${path}`, request));
    return { response, received };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function encoded(body: unknown, encoding: string): Request {
  const text = JSON.stringify(body);
  const payload = encoding === "gzip"
    ? gzipSync(text)
    : encoding === "zstd" && zstdCompress !== undefined ? zstdCompress(Buffer.from(text)) : text;
  return new Request("http://placeholder.invalid", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": encoding },
    body: payload,
  });
}

function plainJson(payload: unknown): Request {
  return new Request("http://placeholder.invalid", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

describe.each(routes)("$api request content-coding", ({ api, path, body }) => {
  it("scans a gzip body and forwards it as plain masked JSON", async () => {
    const { response, received } = await sendToCapture(api, path, encoded(body, "gzip"), (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input as Request;
      expect(request.headers.get("content-encoding")).toBeNull();
      expect(request.headers.get("content-length")).toBeNull();
      return fetch(input, init);
    }) as typeof fetch);
    expect(response.status).toBe(200);
    await response.text();
    expect(received).toHaveLength(1);
    expect(received[0].encoding).toBeUndefined();
    expect(received[0].body).not.toContain(LEAK_WORD);
    expect(received[0].body).toContain("中文");
    expect(received[0].body).toContain(TOKEN_PREFIX);
    expect(received[0].length).toBe(String(Buffer.byteLength(received[0].body)));
    expect(() => JSON.parse(received[0].body)).not.toThrow();
  });

  it("forwards an unchanged gzip body as plain JSON, not the compressed original", async () => {
    const safe = JSON.parse(JSON.stringify(body).replaceAll(LEAK_WORD, "safe"));
    const { response, received } = await sendToCapture(api, path, encoded(safe, "gzip"));
    expect(response.status).toBe(200);
    await response.text();
    expect(received).toHaveLength(1);
    expect(received[0].encoding).toBeUndefined();
    expect(received[0].body).toContain('"stub"');
  });

  it.skipIf(zstdCompress === undefined)("scans a zstd body and forwards it as plain masked JSON", async () => {
    const { response, received } = await sendToCapture(api, path, encoded(body, "zstd"));
    expect(response.status).toBe(200);
    await response.text();
    expect(received).toHaveLength(1);
    expect(received[0].encoding).toBeUndefined();
    expect(received[0].body).not.toContain(LEAK_WORD);
    expect(() => JSON.parse(received[0].body)).not.toThrow();
  });

  it("refuses a body whose coding it cannot decode", async () => {
    const { response, received } = await sendToCapture(api, path, encoded(body, "compress"));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("[body-encoding]");
    expect(received).toHaveLength(0);
  });

  it("refuses a body that claims gzip but does not decode", async () => {
    const request = new Request("http://placeholder.invalid", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    const { response, received } = await sendToCapture(api, path, request);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("[body-encoding]");
    expect(received).toHaveLength(0);
  });

  it("refuses a gzip body that inflates past the scanner byte cap", async () => {
    const request = new Request("http://placeholder.invalid", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1, 0x61)),
    });
    const { response, received } = await sendToCapture(api, path, request);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("[body-cap]");
    expect(received).toHaveLength(0);
  });
});

describe("request size limits", () => {
  it("honors a configured request body cap", async () => {
    const long = { model: "stub", messages: Array.from({ length: 100 }, () => ({
      role: "user",
      content: [{ type: "text", text: "x".repeat(12000) }],
    })) };
    const tight = { ...config, settings: { ...config.settings, max_body_bytes: 1024 * 1024 } };

    const denied = await sendToCapture("openai-completions", "/v1/chat/completions", plainJson(long), undefined, tight);
    expect(denied.response.status).toBe(400);
    expect(await denied.response.text()).toContain("[body-cap]");
    expect(denied.received).toHaveLength(0);

    const allowed = await sendToCapture("openai-completions", "/v1/chat/completions", plainJson(long), undefined, config);
    expect(allowed.response.status).toBe(200);
    await allowed.response.text();
    expect(allowed.received).toHaveLength(1);
  });

  it("forwards a body larger than the previous 4 MiB default", async () => {
    const long = { model: "stub", messages: Array.from({ length: 30 }, () => ({
      role: "user",
      content: [{ type: "text", text: "x".repeat(150000) }],
    })) };
    const allowed = await sendToCapture("openai-completions", "/v1/chat/completions", plainJson(long), undefined, config);
    expect(allowed.response.status).toBe(200);
    await allowed.response.text();
    expect(allowed.received).toHaveLength(1);
    expect(allowed.received[0].body.length).toBeGreaterThan(4 * 1024 * 1024);
  }, 20_000);
});
