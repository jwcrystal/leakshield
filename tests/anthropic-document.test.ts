/**
 * #215: Anthropic `document` blocks under `attachments: "allow"`. PDF bytes
 * cross unscanned like image bytes; text and custom content documents are
 * ordinary text and are masked; any other source shape refuses.
 */

import { createRequire } from "node:module";
import { LLM, Media } from "@opencode/ai";
import * as AnthropicMessages from "@opencode/ai/protocols/anthropic-messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { loadConfig } from "../src/config/loader.js";
import type { GuardConfig } from "../src/types.js";

type Json = Record<string, any>;
type Policy = "block" | "allow";

const WORD = ["ZEPHYR", "CORP"].join("");
const TOKEN = /\[SGP2:[^\]]+\]/;
const BYTES = Buffer.from(`%PDF-1.4 bytes that mention ${WORD}`).toString("base64");
const PNG_BYTES = Buffer.from(`png bytes that mention ${WORD}`).toString("base64");

const config: GuardConfig = {
  ...loadConfig(undefined, process.cwd()),
  nda_keywords: [WORD],
  private_domains: [],
  custom_rules: [],
};

const PDF = { type: "base64", media_type: "application/pdf", data: BYTES };
const IMAGE = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BYTES } };
const document = (source: unknown, rest: Json = {}): Json => ({ type: "document", source, ...rest });
const text = (data: string): Json => ({ type: "text", media_type: "text/plain", data });

const POSITIONS = {
  message: { wrap: (part: Json) => part, pick: (block: Json) => block },
  "tool result": {
    wrap: (part: Json) => ({ type: "tool_result", tool_use_id: "t1", content: [part] }),
    pick: (block: Json) => block.content[0],
  },
} as const;
type Position = keyof typeof POSITIONS;
const positions = Object.keys(POSITIONS) as Position[];

async function send(part: Json, position: Position = "message", attachments: Policy = "allow") {
  const seen: string[] = [];
  const guard = createPiGuard({
    config,
    attachments,
    fetchImpl: (async (input: Request) => {
      seen.push(await input.clone().text());
      return Response.json({});
    }) as unknown as typeof fetch,
  });
  guard.setSession("s1");
  guard.setModel({ api: "anthropic-messages", provider: "stub", id: "m", baseUrl: "https://api.example.test/v1" });
  const { wrap, pick } = POSITIONS[position];
  const response = await guard.handle(new Request("https://api.example.test/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content: [wrap(part)] }] }),
  }));
  const reply = await response.text();
  const sent = seen[0] === undefined ? undefined : (pick(JSON.parse(seen[0]).messages[0].content[0]) as Json);
  return { sent, status: response.status, reply };
}

afterEach(() => vi.restoreAllMocks());

describe.each(positions)("document blocks in a %s under allow", (position) => {
  it.each<[string, Json]>([
    ["inline PDF", document(PDF)],
    ["inline PDF with options", document(PDF, { title: "report.pdf", context: null, citations: { enabled: true }, cache_control: { type: "ephemeral", ttl: "1h" } })],
    ["PDF link", document({ type: "url", url: "https://files.example/report.pdf" })],
    ["uploaded file", document({ type: "file", file_id: "file_011CNha8iCJcU1wXNR6q4V8w" })],
    ["plain text", document(text("The grass is green."))],
    ["empty plain text", document(text(""))],
    ["content string", document({ type: "content", content: "First chunk" })],
    ["content blocks with an image", document({ type: "content", content: [{ type: "text", text: "First chunk" }, IMAGE] })],
  ])("sends a clean %s unchanged", async (_name, part) => {
    expect((await send(part, position)).sent).toEqual(part);
  });

  it("masks the title and context of a PDF and keeps its bytes", async () => {
    const { sent } = await send(document(PDF, { title: `${WORD} plan.pdf`, context: `about ${WORD}` }), position);
    expect(sent!.source).toEqual(PDF);
    expect(sent!.title).toMatch(/\[SGP2:[^\]]+\].*\.pdf$/);
    expect(sent!.context).toMatch(TOKEN);
    expect(JSON.stringify(sent)).not.toContain(WORD);
  });

  it("scans payload-like fields beside the source", async () => {
    const { sent } = await send(document(PDF, { data: WORD, file_data: WORD }), position);
    expect(sent!.source).toEqual(PDF);
    expect(JSON.stringify(sent)).not.toContain(WORD);
  });

  it.each<[string, Json]>([
    ["plain text", document(text(`the ${WORD} plan`), { title: WORD, context: WORD })],
    ["content string", document({ type: "content", content: `the ${WORD} plan` })],
    ["content blocks", document({ type: "content", content: [{ type: "text", text: `the ${WORD} plan` }, { ...IMAGE, title: WORD }] })],
  ])("masks the text of a %s document", async (_name, part) => {
    const { sent } = await send(part, position);
    expect(sent!.type).toBe("document");
    expect(sent!.source.type).toBe(part.source.type);
    expect(JSON.stringify(sent)).toMatch(TOKEN);
    expect(JSON.stringify(sent)).not.toContain(WORD);
    if (Array.isArray(part.source.content)) expect(sent!.source.content[1].source).toEqual(IMAGE.source);
  });

  it.each<[string, Json]>([
    ["link", document({ type: "url", url: `https://files.example/${WORD}.pdf` })],
    ["file id", document({ type: "file", file_id: `file-${WORD}` })],
    ["image link inside content blocks", document({ type: "content", content: [{ type: "image", source: { type: "url", url: `https://files.example/${WORD}.png` } }] })],
  ])("refuses a sensitive %s", async (_name, part) => {
    const { sent, status, reply } = await send(part, position);
    expect(sent).toBeUndefined();
    expect(status).toBe(400);
    expect(reply).not.toContain(WORD);
  });

  it.each<[string, unknown]>([
    ["text labelled as base64", { type: "base64", media_type: "text/plain", data: WORD }],
    ["base64 without a media type", { type: "base64", data: BYTES }],
    ["PDF data that is not base64", { type: "base64", media_type: "application/pdf", data: `the ${WORD} plan` }],
    ["missing PDF data", { type: "base64", media_type: "application/pdf" }],
    ["bytes as a number array", { type: "base64", media_type: "application/pdf", data: [37, 80, 68, 70] }],
    ["text with another media type", { type: "text", media_type: "application/pdf", data: "hello" }],
    ["text without data", { type: "text", media_type: "text/plain" }],
    ["link without a URL", { type: "url", data: BYTES }],
    ["file without an id", { type: "file", data: BYTES }],
    ["unknown source type", { type: "zip", data: BYTES }],
    ["source that is not an object", BYTES],
    ["missing source", undefined],
    ["PDF with an extra source field", { ...PDF, uri: WORD }],
    ["nested document", { type: "content", content: [document(PDF)] }],
    ["unknown content block", { type: "content", content: [{ type: "media", data: PNG_BYTES }] }],
  ])("refuses %s", async (_name, source) => {
    const { sent, status, reply } = await send(document(source), position);
    expect(sent).toBeUndefined();
    expect(status).toBe(400);
    expect(reply).not.toContain("policy=block");
    expect(reply).not.toContain(WORD);
  });

  it.each<[string, Json]>([
    ["PDF", document(PDF)],
    ["text", document(text("The grass is green."))],
  ])("still refuses a %s document under block and names the policy", async (_name, part) => {
    const { sent, status, reply } = await send(part, position, "block");
    expect(sent).toBeUndefined();
    expect(status).toBe(400);
    expect(reply).toContain("policy=block");
  });
});

it("keeps a document-shaped tool argument ordinary data", async () => {
  const input = document({ type: "base64", media_type: "application/pdf", data: WORD });
  const { sent } = await send({ type: "tool_use", id: "t1", name: "write", input });
  expect(JSON.stringify(sent)).not.toContain(WORD);
  expect(sent!.input.source.data).toMatch(TOKEN);
});

it.each(["/v1/messages", "/v1/messages/count_tokens"])("the Claude Code proxy forwards a PDF it read on %s", async (path) => {
  const seen: string[] = [];
  const proxy = createClaudeCodeProxy({
    config,
    attachments: "allow",
    log: () => {},
    fetch: (async (input: Request) => {
      seen.push(await input.clone().text());
      return Response.json({});
    }) as unknown as typeof fetch,
  });
  // The shape Claude Code 2.1.358 sends after reading a PDF.
  const content = [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: `PDF file read: /work/${WORD}.pdf` }, document(PDF)] }];
  const response = await proxy.handle(new Request(`http://127.0.0.1:8787${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", max_tokens: 1, messages: [{ role: "user", content }] }),
  }));
  expect(response.status).toBe(200);
  const sent = JSON.parse(seen[0]!).messages[0].content[0].content;
  expect(sent[1]).toEqual(document(PDF));
  expect(sent[0].text).toMatch(TOKEN);
});

it("OpenCode attachments pass both layers through its own Anthropic serializer", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const Effect = await import(createRequire(new URL("../node_modules/@opencode/ai/package.json", import.meta.url)).resolve("effect/Effect"));
  const hooks: Record<string, (event: unknown) => unknown> = {};
  const domain = (name: string) => ({
    hook: async (hook: string, callback: (event: unknown) => unknown) => {
      hooks[`${name}:${hook}`] = callback;
      return { dispose: async () => {} };
    },
  });
  const guard = createTransparentSessionGuard(config, "allow", true);
  await guard.setup({ session: domain("session"), tool: domain("tool"), aisdk: domain("aisdk") } as never);
  const media = (data: string, mime: string, filename: string) => ({ type: "media", media: Media.base64(data, mime), filename });
  const event: Json = {
    sessionID: "s1", agent: "a", kind: "primary", model: { providerID: "anthropic", id: "m" }, system: [], options: {}, tools: {},
    messages: [{
      id: "m1",
      role: "user",
      content: [
        media(BYTES, "application/pdf", `${WORD}.pdf`),
        media(Buffer.from(`the ${WORD} plan`).toString("base64"), "text/plain", "notes.txt"),
        { type: "text", text: "hi" },
      ],
    }],
  };
  await hooks["session:context"]!(event);
  const model = AnthropicMessages.route.model({ id: "m", provider: "anthropic" } as never);
  const serialized = await Effect.runPromise(
    AnthropicMessages.protocol.body.from(LLM.request({ model, messages: event.messages } as never)),
  ) as Json;
  const outbound: Json = {
    sessionID: "s1",
    kind: "primary",
    request: new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", max_tokens: 1, messages: serialized.messages }),
    }),
  };
  await hooks["session:http.request"]!(outbound);
  const [pdf, notes] = JSON.parse(await outbound.request.text()).messages[0].content;
  expect(pdf.type).toBe("document");
  expect(pdf.source).toEqual(PDF);
  expect(pdf.title).toMatch(/\[SGP2:[^\]]+\]\.pdf$/);
  expect(notes.type).toBe("document");
  expect(notes.source.data).toMatch(TOKEN);
  expect(JSON.stringify([pdf, notes])).not.toContain(WORD);
});
