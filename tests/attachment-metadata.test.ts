/**
 * #172: under `attachments: "allow"` only the attachment's inline bytes may
 * cross unscanned. File names, URLs, ids and other metadata of the same part
 * are scanned — and everyday attachments must keep working unchanged.
 */

import { Media } from "@opencode/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiGuard } from "../src/adapters/pi/guard.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import { createNumberCheck, inspectAttachment } from "../src/core/attachment-fields.js";
import { loadConfig } from "../src/config/loader.js";
import type { GuardConfig } from "../src/types.js";

type Json = Record<string, any>;

const WORD = ["ZEPHYR", "CORP"].join("");
const AWS_ID = ["AKIA", "Q7VR2MX9PL4KT8WN"].join("");
const EMAIL = ["alice", "corp-example.com"].join("@");
const TOKEN = /\[SGP2:[^\]]+\]/;
const BYTES = Buffer.from(`bytes that mention ${WORD}`).toString("base64");
const CARD_16 = Number(["41111111", "11111111"].join(""));
const CARD_17 = ["67591234", "567890123"].join("");
const PNG = `data:image/png;base64,${BYTES}`;
const PDF = `data:application/pdf;base64,${BYTES}`;
const SECRET_URL = `https://files.example/${WORD}.png`;

const config: GuardConfig = {
  ...loadConfig(undefined, process.cwd()),
  nda_keywords: [WORD],
  private_domains: [],
  custom_rules: [],
};

const DIALECTS = {
  chat: { api: "openai-completions", path: "/v1/chat/completions", body: (part: Json) => ({ model: "m", messages: [{ role: "user", content: [part] }] }), part: (body: Json) => body.messages[0].content[0] },
  anthropic: { api: "anthropic-messages", path: "/v1/messages", body: (part: Json) => ({ model: "m", max_tokens: 1, messages: [{ role: "user", content: [part] }] }), part: (body: Json) => body.messages[0].content[0] },
  anthropicTool: { api: "anthropic-messages", path: "/v1/messages", body: (part: Json) => ({ model: "m", max_tokens: 1, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [part] }] }] }), part: (body: Json) => body.messages[0].content[0].content[0] },
  responses: { api: "openai-responses", path: "/v1/responses", body: (part: Json) => ({ model: "m", input: [{ role: "user", content: [part] }] }), part: (body: Json) => body.input[0].content[0] },
  responsesTool: { api: "openai-responses", path: "/v1/responses", body: (part: Json) => ({ model: "m", input: [{ type: "function_call_output", call_id: "c1", output: [part] }] }), part: (body: Json) => body.input[0].output[0] },
} as const;
type Dialect = keyof typeof DIALECTS;

async function send(dialect: Dialect, part: Json, cfg: GuardConfig = config): Promise<{ sent?: Json; status: number; reply: string }> {
  const { api, path, body, part: pick } = DIALECTS[dialect];
  const seen: string[] = [];
  const guard = createPiGuard({
    config: cfg,
    attachments: "allow",
    fetchImpl: (async (input: Request) => {
      seen.push(await input.clone().text());
      return Response.json({});
    }) as unknown as typeof fetch,
  });
  guard.setSession("s1");
  guard.setModel({ api, provider: "stub", id: "m", baseUrl: "https://api.example.test/v1" });
  const response = await guard.handle(new Request(`https://api.example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body(part)),
  }));
  const reply = await response.text();
  return { sent: seen[0] === undefined ? undefined : pick(JSON.parse(seen[0])), status: response.status, reply };
}

afterEach(() => vi.restoreAllMocks());

describe("everyday attachments pass unchanged under allow", () => {
  const image = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  it.each<[string, Dialect, Json]>([
    ["chat inline image", "chat", { type: "image_url", image_url: { url: PNG, detail: "high" } }],
    ["chat raw base64 image (compatible gateways)", "chat", { type: "image_url", image_url: { url: `iVBORw0KGgo${BYTES}` } }],
    ["chat PDF", "chat", { type: "file", file: { filename: "report 2026-12-30.pdf", file_data: PDF } }],
    ["chat uploaded file", "chat", { type: "file", file: { file_id: "file-6F2ksmvXxt4VdoqmHRw6kL" } }],
    ["anthropic image with cache_control", "anthropic", { ...image(BYTES), cache_control: { type: "ephemeral", ttl: "1h" } }],
    ["anthropic image from the Files API", "anthropic", { type: "image", source: { type: "file", file_id: "file_011CNha8iCJcU1wXNR6q4V8w" } }],
    ["anthropic screenshot in a tool result", "anthropicTool", image(BYTES)],
    ["responses image", "responses", { type: "input_image", image_url: PNG, detail: "auto" }],
    ["responses image with null fields", "responses", { type: "input_image", image_url: PNG, file_id: null, detail: "auto" }],
    ["responses file", "responses", { type: "input_file", filename: "notes.docx", file_data: BYTES }],
    ["responses screenshot in a tool output", "responsesTool", { type: "input_image", image_url: PNG }],
  ])("%s", async (_name, dialect, part) => {
    expect((await send(dialect, part)).sent).toEqual(part);
  });

  it.each([
    "https://images.unsplash.com/photo-1518791841217-8f162f1e1131?w=800&q=80",
    "https://github.com/user-attachments/assets/1f0b7d8e-3c55-4a9e-9f0e-2b7c0a9d1e23",
    "https://platform.claude.com/docs/images/vision-example.jpg",
    "https://x.example/%E6%88%AA%E5%9C%96.png",
    "http://192.168.1.20:8080/shot.png",
    "https://cdn.discordapp.com/attachments/1098765432109876543/1198765432109876543/a.png?ex=67723d1a&is=6770eb9a&hm=9f2c4be1d07a63558e90ab14cd27f36b80e1954ac7d2360bfa1857e4c93d6021&",
    // Snowflake ids pass the card checksum about one time in ten.
    "https://cdn.discordapp.com/attachments/1098765432109876543/1198765432109876543/image.png",
    "https://cdn.discordapp.com/emojis/1198765432109876541.png?size=96",
    "https://cdn.discordapp.com/emojis/1198765432109876541.avif?animated=true",
  ])("clean URL %s", async (url) => {
    const withUrlRule: GuardConfig = { ...config, settings: { ...config.settings, rule_overrides: { ...config.settings.rule_overrides, url: true } } };
    for (const cfg of [config, withUrlRule]) {
      expect((await send("chat", { type: "image_url", image_url: { url } }, cfg)).sent).toEqual({ type: "image_url", image_url: { url } });
      expect((await send("anthropic", { type: "image", source: { type: "url", url } }, cfg)).sent).toEqual({ type: "image", source: { type: "url", url } });
      expect((await send("responses", { type: "input_file", file_url: url }, cfg)).sent).toEqual({ type: "input_file", file_url: url });
    }
  });
});

describe("attachment metadata is masked under allow", () => {
  it.each<[string, Dialect, Json, (part: Json) => string]>([
    ["chat filename", "chat", { type: "file", file: { filename: `r-${WORD}.pdf`, file_data: PDF } }, (part) => part.file.filename],
    ["responses filename", "responses", { type: "input_file", filename: `r-${WORD}.pdf`, file_data: PDF }, (part) => part.filename],
    ["email filename keeps its extension", "responses", { type: "input_file", filename: `${EMAIL}.pdf`, file_data: PDF }, (part) => part.filename],
  ])("%s", async (_name, dialect, part, name) => {
    const { sent } = await send(dialect, part);
    expect(JSON.stringify(sent)).not.toContain(WORD);
    expect(JSON.stringify(sent)).not.toContain(EMAIL);
    expect(name(sent!)).toMatch(/\[SGP2:[^\]]+\]\.pdf$/);
    expect(JSON.stringify(sent)).toContain(BYTES);
  });

  it("masks the whole name when only the full text is sensitive", async () => {
    const keyword = ["zephyr", "plan.pdf"].join("-");
    const { sent } = await send("responses", { type: "input_file", filename: keyword, file_data: PDF }, { ...config, nda_keywords: [keyword] });
    expect(sent!.filename).toMatch(TOKEN);
    expect(sent!.filename).not.toContain("zephyr");
  });

  it("never lets the preserved extension complete a second sensitive value", async () => {
    const keyword = ["plan", "pdf"].join(".");
    const { sent } = await send("responses", { type: "input_file", filename: `${WORD} ${keyword}`, file_data: PDF }, { ...config, nda_keywords: [WORD, keyword] });
    expect(sent!.filename).not.toContain(WORD);
    expect(sent!.filename).not.toContain(keyword);
  });

  it("masks titles and unknown fields, keys included", async () => {
    const { sent } = await send("anthropic", {
      type: "image", title: `plan ${WORD}`, extra: { [WORD]: [`about ${WORD}`] },
      source: { type: "base64", media_type: "image/png", data: BYTES },
    });
    expect(JSON.stringify(sent)).not.toContain(WORD);
    expect(sent!.source.data).toBe(BYTES);
  });
});

describe("unmaskable attachment fields refuse under allow", () => {
  const encoded = [...WORD].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
  it.each<[string, Dialect, Json]>([
    ["chat URL", "chat", { type: "image_url", image_url: { url: SECRET_URL } }],
    ["chat URL as a string", "chat", { type: "image_url", image_url: SECRET_URL }],
    ["bare text in a URL field", "chat", { type: "image_url", image_url: { url: `images/${WORD}` } }],
    ["percent-encoded URL", "chat", { type: "image_url", image_url: { url: `https://files.example/${encoded}.png` } }],
    ["presigned URL", "chat", { type: "image_url", image_url: { url: `https://b.s3.amazonaws.com/x.png?X-Amz-Credential=${AWS_ID}%2F20261230%2Fus-east-1` } }],
    ["card number in a URL", "chat", { type: "image_url", image_url: { url: `https://files.example/${["41111111", "11111111"].join("")}/a.png` } }],
    // Card-shaped ids outside a Discord path keep the card rule.
    ["17-digit card number on another host", "chat", { type: "image_url", image_url: { url: `https://files.example/${CARD_17}/a.png` } }],
    ["card number in a Discord query", "chat", { type: "image_url", image_url: { url: `https://cdn.discordapp.com/a.png?lookup=/${CARD_17}/x` } }],
    ["card number behind a fake Discord host", "chat", { type: "image_url", image_url: { url: `https://cdn.discordapp.com@files.example/${CARD_17}/a.png` } }],
    ["numeric card number in metadata", "chat", { type: "image_url", image_url: { url: PNG }, metadata: { nested: [{ card: CARD_16 }] } }],
    ["numeric card number in provider metadata", "anthropic", { type: "image", source: { type: "base64", media_type: "image/png", data: BYTES }, providerMetadata: { card: CARD_16 } }],
    ["doubly encoded URL", "chat", { type: "image_url", image_url: { url: `https://files.example/${encoded.replaceAll("%", "%25")}.png` } }],
    ["email in a URL", "chat", { type: "image_url", image_url: { url: `https://files.example/${EMAIL}/a.png` } }],
    ["anthropic URL", "anthropic", { type: "image", source: { type: "url", url: SECRET_URL } }],
    ["anthropic tool-result URL", "anthropicTool", { type: "image", source: { type: "url", url: SECRET_URL } }],
    ["responses image URL", "responses", { type: "input_image", image_url: SECRET_URL }],
    ["responses file URL", "responses", { type: "input_file", file_url: SECRET_URL }],
    ["file id", "chat", { type: "file", file: { file_id: WORD } }],
    ["media type", "anthropic", { type: "image", source: { type: "base64", media_type: WORD, data: BYTES } }],
    ["data URL name", "chat", { type: "file", file: { file_data: `data:application/pdf;name=${WORD}.pdf;base64,${BYTES}` } }],
    ["plain data URL", "chat", { type: "image_url", image_url: { url: `data:text/plain,${WORD}` } }],
    ["text behind a base64 label", "chat", { type: "image_url", image_url: { url: `data:image/png;base64,see ${WORD}!` } }],
    ["plain text as data", "anthropic", { type: "image", source: { type: "base64", media_type: "image/png", data: `see ${WORD}` } }],
    ["text source", "anthropic", { type: "image", source: { type: "text", media_type: "text/plain", data: WORD } }],
    ["no payload", "chat", { type: "file", note: WORD }],
  ])("%s", async (_name, dialect, part) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sent, status, reply } = await send(dialect, part);
    expect(sent).toBeUndefined();
    expect(status).toBe(400);
    expect(reply).toMatch(/attachment-(url|field|payload)/);
    for (const text of [reply, JSON.stringify(warn.mock.calls)]) {
      expect(text).not.toContain(WORD);
      expect(text).not.toContain(AWS_ID);
      expect(text).not.toContain(EMAIL);
    }
  });
});

it("keeps timestamps, sizes and Discord ids that pass the card checksum", async () => {
  // Both numbers and the id satisfy the checksum by chance.
  const part = { type: "image_url", image_url: { url: PNG }, metadata: { time: 1767052800002, size: 204800 } };
  const luhn = (text: string): boolean =>
    [...text].reverse().reduce((sum, char, index) => {
      const digit = Number(char) * (index % 2 === 1 ? 2 : 1);
      return sum + (digit > 9 ? digit - 9 : digit);
    }, 0) % 10 === 0;
  while (!luhn(String(part.metadata.time))) part.metadata.time++;
  expect((await send("chat", part)).sent).toEqual(part);
  const url = `https://media.discordapp.net/attachments/${CARD_17}/a.png`;
  expect((await send("chat", { type: "image_url", image_url: { url } })).sent).toEqual({ type: "image_url", image_url: { url } });
});

/** Increments the last digits until the digits of `text` pass the card checksum. */
function cardShaped(make: (tail: string) => string, width: number): string {
  for (let tail = 0; tail < 60; tail++) {
    const text = make(String(tail).padStart(width, "0"));
    const digits = [...text.replace(/\D/g, "")].reverse();
    const sum = digits.reduce((total, char, index) => {
      const digit = Number(char) * (index % 2 === 1 ? 2 : 1);
      return total + (digit > 9 ? digit - 9 : digit);
    }, 0);
    if (sum % 10 === 0) return text;
  }
  throw new Error("no card-shaped value");
}
const EPOCH_MS = cardShaped((tail) => `17986161000${tail}`, 2);
const COMPACT_TIME = cardShaped((tail) => `202612301530${tail}`, 2);
const SPLIT_TIME = cardShaped((tail) => `20261230-1530${tail}`, 2);
const WINDOWS_TIME = cardShaped((tail) => `2026-12-30 1530${tail}`, 2);
const DASHED_TIME = cardShaped((tail) => `2026-12-30-15-30-${tail}`, 2);

describe("everyday names that resemble a card number or an email address", () => {
  it.each([
    `https://assets.example.test/thumbnail.png?ts=${EPOCH_MS}`,
    `https://assets.example.test/photo-${EPOCH_MS}-8f162f1e1131?w=800&q=80`,
    `https://assets.example.test/${COMPACT_TIME}.png`,
    `https://assets.example.test/Screenshot_${SPLIT_TIME}.png`,
    `https://assets.example.test/Screenshot%20${WINDOWS_TIME.replace(" ", "%20")}.png`,
    `https://assets.example.test/shot-${DASHED_TIME}.png`,
    `https://assets.example.test/shot%20${EPOCH_MS}.png`,
    "https://assets.example.test/path/screenshot@2x.png",
    "https://assets.example.test/path/screenshot%402x.png",
    "https://assets.example.test/icon@1.5x.webp",
    "https://assets.example.test/icon@3x-dark.png",
    "https://assets.example.test/icon@2x.0a1b2c3d.png",
  ])("sends the link %s unchanged", async (url) => {
    const part = { type: "image_url", image_url: { url } };
    expect((await send("chat", part)).sent).toEqual(part);
  });

  it.each([
    `Screenshot_${SPLIT_TIME}.png`, `Screenshot ${WINDOWS_TIME}.png`, `${EPOCH_MS}.jpg`, `${COMPACT_TIME}.pdf`,
    "logo@2x.png", "logo@3x.png", "logo@2x.ab123456.png", "logo@2x.deadbeef.png", "logo@1.5x.ddeeaabbcc1122ff.webp",
  ])("sends the file name %s unchanged", async (filename) => {
    const part = { type: "input_file", filename, file_data: PNG };
    expect((await send("responses", part)).sent).toEqual(part);
  });

  it.each([
    ["logo@2x.ab123456.png", "ab[0-9]{6}$", "ab123456"],
    [`Screenshot ${EPOCH_MS} staff-12345.png`, "staff-[0-9]{5}$", "staff-12345"],
    [`${EPOCH_MS}-staff-12345@2x.png`, "staff-[0-9]{5}(?=@2x$)", "staff-12345"],
    [`Screenshot ${EPOCH_MS} logo@2x.ab123456.png`, "ab[0-9]{6}$", "ab123456"],
    [`shot-${EPOCH_MS}.png`, "[0-9]{13}$", EPOCH_MS],
    ["staff-12345@2x.ab123456.png", "staff-[0-9]{5}(?=@2x[.][a-f0-9]{8}$)", "staff-12345"],
    [`Screenshot ${EPOCH_MS} staff-12345@2x.ab123456.png`, "staff-[0-9]{5}(?=@2x[.][a-f0-9]{8}$)", "staff-12345"],
  ])("still applies a rule that matches only the stem of %s", async (filename, pattern, secret) => {
    const cfg = { ...config, custom_rules: [{ id: "code", pattern, severity: "HIGH", description: "code" }] as GuardConfig["custom_rules"] };
    const { sent } = await send("responses", { type: "input_file", filename, file_data: PNG }, cfg);
    expect(sent!.filename).toMatch(TOKEN);
    expect(sent!.filename).not.toContain(secret);
  });

  it("never reads part of a grouped card number as a time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // `%20` plus these groups would read as the year 2060.
    const card = cardShaped((tail) => `6011-1003-2545-52${tail}`, 2);
    for (const text of [`a%20${card}`, `a ${card}`, `${SPLIT_TIME}_a ${card}`, `${card}%20${EPOCH_MS}`]) {
      const { sent } = await send("responses", { type: "input_file", filename: `${text}.png`, file_data: PNG });
      expect(JSON.stringify(sent) ?? "").not.toContain(card);
      expect((await send("chat", { type: "image_url", image_url: { url: `https://assets.example.test/${text}.png` } })).sent).toBeUndefined();
    }
  });

  it("still catches real values next to them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const tail of [`${CARD_16}/${EPOCH_MS}.png`, `${EMAIL}/logo@2x.png`, `logo@2x.png-${EMAIL}`, `${AWS_ID}-${SPLIT_TIME}.png`, `${["bob", "2x.com"].join("@")}.png`]) {
      expect((await send("chat", { type: "image_url", image_url: { url: `https://assets.example.test/${tail}` } })).sent).toBeUndefined();
    }
    for (const [filename, secret] of [[`${WORD} ${SPLIT_TIME}.png`, WORD], [`${CARD_16} ${EPOCH_MS}.png`, String(CARD_16)], [`${EMAIL} logo@2x.png`, EMAIL], [`${EMAIL} logo@2x.deadbeef.png`, EMAIL], [`${WORD}@2x.deadbeef.png`, WORD]]) {
      expect(JSON.stringify((await send("responses", { type: "input_file", filename, file_data: PNG })).sent)).not.toContain(secret);
    }
    const { sent } = await send("chat", { type: "image_url", image_url: { url: `https://assets.example.test/${EPOCH_MS}.png` } }, { ...config, nda_keywords: [EPOCH_MS] });
    expect(sent).toBeUndefined();
    const named = await send("responses", { type: "input_file", filename: `${EPOCH_MS}.png`, file_data: PNG }, { ...config, nda_keywords: [EPOCH_MS] });
    expect(JSON.stringify(named.sent)).not.toContain(EPOCH_MS);
  });
});

it("refuses before issuing a mapping when a payload field name is itself a keyword", () => {
  const checks = { isTransportSafe: () => true, isTransportSafeIgnoringCards: () => true, isTextSafe: (text: string) => text !== "image_url", isNumberSafe: () => true };
  expect(inspectAttachment({ type: "input_image", image_url: PNG, title: WORD }, checks)).toBe("attachment-field");
});

it("still refuses a long numeric id that is itself a configured keyword", async () => {
  const id = "1098765432109876543";
  const { sent } = await send("chat", { type: "image_url", image_url: { url: `https://cdn.discordapp.com/${id}/a.png` } }, { ...config, nda_keywords: [id] });
  expect(sent).toBeUndefined();
});

it("refuses overly deep metadata without overflowing", () => {
  let deep: Json = {};
  for (let index = 0; index < 5000; index++) deep = { entry: deep };
  let containers: Json = { url: PNG };
  for (let index = 0; index < 5000; index++) containers = { file: containers };
  const checks = { isTransportSafe: () => true, isTransportSafeIgnoringCards: () => true, isTextSafe: () => true, isNumberSafe: () => true };
  const image = { type: "image_url", image_url: { url: PNG } };
  expect(inspectAttachment({ ...image, metadata: deep }, checks)).toBe("attachment-field");
  expect(inspectAttachment({ ...image, file: containers }, checks)).toBe("attachment-field");
});

it("scans repeated numbers once and bounds distinct ones over the whole request", () => {
  const scan = vi.fn(() => true);
  const isNumberSafe = createNumberCheck(scan, scan);
  for (let index = 0; index < 1000; index++) expect(isNumberSafe(0)).toBe(true);
  expect(scan).toHaveBeenCalledTimes(1);
  let refused = 0;
  for (let index = 0; index < 250_000; index++) if (!isNumberSafe(index / 7)) refused++;
  expect(refused).toBeGreaterThan(0);
  expect(scan.mock.calls.length).toBeLessThanOrEqual(20_000);
});

describe("OpenCode session layer under allow", () => {
  async function run(content: unknown[], options: { cfg?: GuardConfig; wire?: boolean; hook?: string; role?: string } = {}): Promise<Json> {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const hooks: Record<string, (event: unknown) => unknown> = {};
    const domain = (name: string) => ({
      hook: async (hook: string, callback: (event: unknown) => unknown) => {
        hooks[`${name}:${hook}`] = callback;
        return { dispose: async () => {} };
      },
    });
    const guard = createTransparentSessionGuard(options.cfg ?? config, "allow", options.wire ?? true);
    await guard.setup({ session: domain("session"), tool: domain("tool"), aisdk: domain("aisdk") } as never);
    const event: Json = {
      sessionID: "s1", agent: "a", kind: "primary", model: { providerID: "openai", id: "m" },
      system: [], options: {}, tools: {}, messages: [{ id: "m1", role: options.role ?? "user", content }],
    };
    await hooks[options.hook ?? "session:context"]!(event);
    return event;
  }
  const toolResult = (value: unknown[]) => [{ type: "tool-result", id: "c1", name: "read", result: { type: "content", value } }];

  it.each([true, false])("masks the file name in place and keeps the Media instance (wire=%s)", async (wire) => {
    const media = Media.base64(BYTES, "application/pdf");
    const part: Json = { type: "media", media, filename: `r-${WORD}.pdf`, metadata: { title: WORD } };
    const event = await run([part], { wire });
    expect(event.messages[0].content[0]).toBe(part);
    expect(part.media).toBe(media);
    expect(part.media.inline().base64).toBe(BYTES);
    expect(part.filename).toMatch(/^r-\[SGP2:[^\]]+\]\.pdf$/);
    expect(JSON.stringify(event)).not.toContain(WORD);
  });

  it.each(["session:context", "session:compaction"])("keeps clean attachments untouched in %s, frozen ones included", async (hook) => {
    const bytes = Media.bytes(new Uint8Array([137, 80, 78, 71]), "image/png");
    const frozen = Object.freeze({ type: "media", media: Media.url("https://files.example/a.png", { mediaType: "image/png" }), filename: "a.png" });
    const event = await run([{ type: "media", media: bytes, filename: "shot.png" }, frozen], { hook });
    expect(event.messages[0].content[0].media).toBe(bytes);
    expect(event.messages[0].content[1]).toBe(frozen);
    expect(event.messages[0].content.at(-1).text).toContain("allowed through unscanned");
  });

  it.each([true, false])("keeps retina and timestamped attachments (wire=%s)", async (wire) => {
    const content = [
      { type: "media", media: Media.bytes(new Uint8Array([137, 80, 78, 71]), "image/png"), filename: "logo@2x.png" },
      { type: "media", media: Media.base64(BYTES, "image/png"), filename: `Screenshot ${WINDOWS_TIME}.png` },
      { type: "media", media: Media.url(`https://assets.example.test/a@2x.png?ts=${EPOCH_MS}`, { mediaType: "image/png" }) },
    ];
    const before = content.map((part) => ({ ...part }));
    const event = await run(content, { wire });
    expect(event.messages[0].content.slice(0, 3)).toEqual(before);
  });

  it("keeps tool screenshots and masks their names", async () => {
    const event = await run(toolResult([
      { type: "file", uri: PNG, mime: "image/png", name: "shot.png" },
      { type: "file", uri: BYTES, mime: "image/png", name: `${WORD}.png` },
    ]), { role: "tool" });
    const [clean, named] = event.messages[0].content[0].result.value;
    expect(clean).toEqual({ type: "file", uri: PNG, mime: "image/png", name: "shot.png" });
    expect(named.uri).toBe(BYTES);
    expect(named.name).toMatch(/^\[SGP2:[^\]]+\]\.png$/);
  });

  it("replaces an unsafe attachment with a notice instead of failing the conversation", async () => {
    const good = { type: "media", media: Media.base64(BYTES, "image/png"), filename: "ok.png" };
    const event = await run([
      { type: "text", text: "look" },
      { type: "media", media: Media.url(SECRET_URL, { mediaType: "image/png" }) },
      good,
    ]);
    expect(event.messages[0].content[1]).toEqual({ type: "text", text: expect.stringContaining("attachment omitted") });
    expect(event.messages[0].content[2]).toBe(good);
    expect(JSON.stringify(event)).not.toContain(WORD);

    const nested = await run(toolResult([{ type: "file", uri: SECRET_URL, mime: "image/png" }]), { role: "tool" });
    expect(JSON.stringify(nested)).not.toContain(WORD);
    expect(nested.messages[0].content[0].result.value[0].text).toContain("attachment omitted");
  });

  it("masks a sensitive metadata key without replacing the message containers", async () => {
    const media = Media.base64(BYTES, "image/png");
    const part = { type: "media", media, metadata: { [WORD]: 1 } };
    const event = await run([part]);
    expect(event.messages[0].content[0].media).toBe(media);
    expect(JSON.stringify(event)).not.toContain(WORD);
  });

  it.each<[string, (media: unknown) => Json]>([
    ["frozen part", (media) => Object.freeze({ type: "media", media, filename: `${WORD}.png` })],
    ["frozen metadata", (media) => ({ type: "media", media, metadata: Object.freeze({ note: WORD }) })],
    ["frozen part with a sensitive key", (media) => Object.freeze({ type: "media", media, metadata: { [WORD]: 1 } })],
  ])("omits an attachment that cannot be rewritten, (%s)", async (_name, make) => {
    const event = await run([make(Media.base64(BYTES, "image/png"))]);
    expect(JSON.stringify(event)).not.toContain(WORD);
    expect(event.messages[0].content).toEqual([{ type: "text", text: expect.stringContaining("attachment omitted") }]);
  });

  it.each<[string, (index: number) => string, Partial<GuardConfig>]>([
    ["name", (index) => `person-${index}@corp-example.com.png`, {}],
    // Only the stem matches, so the full name looks clean.
    ["stem", (index) => `staff-${String(index).padStart(5, "0")}.png`, {
      custom_rules: [{ id: "staff", pattern: "staff-[0-9]{5}$", severity: "HIGH", description: "staff id" }] as GuardConfig["custom_rules"],
    }],
  ])("issues no mapping for omitted attachments (%s)", async (_name, filename, extra) => {
    // More distinct values than a session can hold (4096): the later text is
    // masked only if the omitted names took no capacity.
    const media = Media.base64(BYTES, "image/png");
    const frozen = Array.from({ length: 4200 }, (_, index) =>
      Object.freeze({ type: "media", media, filename: filename(index) }));
    const event = await run([...frozen, { type: "text", text: `write to ${EMAIL}` }], { cfg: { ...config, ...extra } });
    expect(event.messages[0].content[0].text).toContain("attachment omitted");
    expect(event.messages[0].content.at(-1).text).toMatch(TOKEN);
    expect(JSON.stringify(event)).not.toContain("corp-example.com");
  }, 60_000);
});
