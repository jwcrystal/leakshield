import { describe, it, expect } from "vitest";
import { scanTextWithDecoding } from "../src/scanner/encoding.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: ["CONFIDENTIAL"],
  private_domains: [],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_detection: true,
  },
};

const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function decodedKinds(text: string): string[] {
  return scanTextWithDecoding(text, config).decoded.map((result) => result.kind);
}

describe("base64url and unpadded Base64 candidates", () => {
  it("decodes the url-safe alphabet and reports the exact run span", () => {
    const encoded = base64url(`x\u00be${AWS_KEY} x`);
    expect(encoded).toContain("-");
    const text = `deploy ${encoded} now`;
    const scan = scanTextWithDecoding(text, config);
    expect(scan.safe).toBe(false);
    // The standard-alphabet suffix after "-" is a second, legitimate run: the
    // two overlap and together cover the whole value.
    const span = { start: text.indexOf(encoded), end: text.indexOf(encoded) + encoded.length };
    expect(scan.runs.some((run) => run.start <= span.start && run.end >= span.end)).toBe(true);
  });

  it("maps the url-safe '_' back to '/' before decoding", () => {
    const encoded = base64url(`x\u00bf${AWS_KEY} x`);
    expect(encoded).toContain("_");
    const scan = scanTextWithDecoding(encoded, config);
    expect(scan.decoded.some((result) => result.kind === "Base64")).toBe(true);
  });

  it("masks an unpadded value whose length is 4k+2", () => {
    const payload = `${AWS_KEY} x`;
    const encoded = Buffer.from(payload).toString("base64").replace(/=+$/, "");
    expect(encoded.length % 4).toBe(2);
    const created = createPseudonymizer(config);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const input = `deploy ${encoded} now`;
    const result = created.protectText("s", input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: input });
  });

  it("masks an unpadded value whose length is 4k+3", () => {
    const encoded = Buffer.from(AWS_KEY).toString("base64").replace(/=+$/, "");
    expect(encoded.length % 4).toBe(3);
    const created = createPseudonymizer(config);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const input = `key=${encoded}`;
    const result = created.protectText("s", input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: input });
  });

  it("rejects a 4k+1 candidate even though a lenient decode would expose the key", () => {
    const encoded = Buffer.from(`${AWS_KEY} x`).toString("base64url");
    const impossible = encoded + "AAA";
    expect(impossible.length % 4).toBe(1);
    // A lenient decode of the first 30 chars would contain the key.
    expect(impossible.slice(0, 30)).toBe(encoded);
    expect(decodedKinds(impossible)).not.toContain("Base64");
  });

  it("keeps a canonical 4k unpadded value readable after a binary prefix", () => {
    // 24 bytes decode to 32 Base64 chars with no '='. That is canonical and
    // was supported before this PR; the binary prefix must not turn it into a
    // rejected new form.
    const payload = Buffer.concat([
      Buffer.from([0xff, 0xfe, 0x00, 0x01]),
      Buffer.from(AWS_KEY),
    ]);
    const encoded = payload.toString("base64");
    expect(encoded.length % 4).toBe(0);
    expect(encoded).not.toContain("=");
    expect(decodedKinds(encoded)).toContain("Base64");
  });

  it.each([
    ["a kebab-case identifier", "my-super-long-kebab-case-component-name-abc"],
    ["a UUID", "550e8400-e29b-41d4-a716-446655440000"],
    ["a git hash", "9fceb02d0ae598e95dc970b74767f19372d61af8"],
  ])("does not treat %s as Base64", (_name, text) => {
    expect(decodedKinds(text)).not.toContain("Base64");
  });
});
