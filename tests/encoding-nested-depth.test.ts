import { describe, it, expect } from "vitest";
import { scanText } from "../src/scanner/engine.js";
import { scanTextWithDecoding } from "../src/scanner/encoding.js";
import { toDecisionResult } from "../src/decision/model.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const BASE64URL = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const BASE64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");
const HEX = (value: string): string => Buffer.from(value, "utf8").toString("hex");
const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";

/** Percent-encode every code unit so the decoded value keeps its exact form. */
function percentEncode(value: string): string {
  return [...value]
    .map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

// fictional nested secret: a well-formed JWT with no real credentials
const JWT = [
  BASE64URL('{"alg":"HS256","typ":"JWT"}'),
  BASE64URL('{"sub":"nested-fixture"}'),
  "ZmFrZS1zaWduYXR1cmUtZm9yLW5lc3RlZC1kZWNvZGluZw",
].join(".");

function config(depth: 0 | 1 | 2, maxChars = 20000): GuardConfig {
  return {
    nda_keywords: ["CONFIDENTIAL"],
    private_domains: [],
    custom_rules: [],
    settings: {
      max_chars: maxChars,
      show_line_numbers: true,
      preview_length: 60,
      encoding_depth: depth,
    },
  };
}

describe("nested decoding (encoding_depth: 2)", () => {
  it("detects a JWT behind two Base64 layers only at depth 2", () => {
    const once = BASE64(JWT);
    const twice = BASE64(once);
    expect(scanText(twice, config(1)).safe).toBe(true);
    const scan = scanText(twice, config(2));
    expect(scan.safe).toBe(false);
    expect(scan.findings.length).toBeGreaterThan(0);
    // The whole outer candidate is the masked run.
    expect(scan.findings[0].match_start).toBe(0);
    expect(scan.findings[0].match_end).toBe(twice.length);
  });

  it("detects a JWT behind percent then Base64", () => {
    const encoded = encodeURIComponent(BASE64(JWT));
    expect(scanText(encoded, config(1)).safe).toBe(true);
    const scan = scanText(encoded, config(2));
    expect(scan.safe).toBe(false);
    const spans = scan.findings.map((finding) => [finding.match_start, finding.match_end]);
    expect(spans).toContainEqual([0, encoded.length]);
  });

  it("detects a JWT behind hex then Base64", () => {
    const encoded = HEX(BASE64(JWT));
    expect(scanText(encoded, config(1)).safe).toBe(true);
    expect(scanText(encoded, config(2)).safe).toBe(false);
  });

  it("stops at two layers", () => {
    const thrice = BASE64(BASE64(BASE64(JWT)));
    expect(scanText(thrice, config(2)).safe).toBe(true);
  });

  it("does not turn ordinary long identifiers into nested candidates", () => {
    const text = [
      "id: 123e4567-e89b-12d3-a456-426614174000",
      "slug: this-is-a-long-kebab-case-identifier-name",
      "sha: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    ].join("\n");
    expect(scanText(text, config(2)).safe).toBe(true);
  });

  it("reports and anchors the nested finding through scanTextWithDecoding", () => {
    const twice = BASE64(BASE64(JWT));
    const scan = scanTextWithDecoding(twice, config(2));
    expect(scan.safe).toBe(false);
    expect(scan.attributable).toBe(true);
    expect(scan.decoded.map((result) => result.kind)).toContain("Base64");
    expect(scan.runs).toHaveLength(1);
  });

  it("fails closed on a hidden nested occurrence instead of missing it", () => {
    const twice = BASE64(BASE64(JWT));
    const hidden = `${twice.slice(0, 12)}\u200B${twice.slice(12)}`;
    const scan = scanTextWithDecoding(hidden, config(2));
    expect(scan.safe).toBe(false);
    expect(scan.attributable).toBe(false);
    // anchorDecodedFindings drops the offsets, so no redaction is attempted.
    const anchored = scanText(hidden, config(2));
    expect(anchored.safe).toBe(false);
  });

  it("detects a hidden character inside the inner encoded run", () => {
    const inner = BASE64(AWS_KEY);
    const hiddenInner = `${inner.slice(0, 8)}\u200B${inner.slice(8)}`;
    const outer = BASE64(hiddenInner);
    const cfg = config(2);
    expect(scanText(outer, cfg).safe).toBe(false);
    const decision = toDecisionResult(scanText(outer, cfg), outer, cfg);
    expect(decision.redactedContent).toBeDefined();
    expect(decision.redactedContent).not.toContain(outer);
  });

  it("masks a nested secret even when the first URL layer already has a finding", () => {
    // First layer decodes to CONFIDENTIAL (a direct finding) followed by a
    // Base64 AWS key. Masking only the first finding's span used to leave the
    // whole encoded key in the decoded text.
    const encodedKey = percentEncode(BASE64(AWS_KEY));
    const text = `${percentEncode("CONFIDENTIAL")}!!${encodedKey}`;
    const cfg = config(2);
    const scan = scanText(text, cfg);
    expect(scan.safe).toBe(false);
    expect(scan.findings.some((finding) => finding.description.includes("AWS"))).toBe(true);
    const decision = toDecisionResult(scan, text, cfg);
    expect(decision.redactedContent).toBeDefined();
    expect(decision.redactedContent).not.toContain(encodedKey);
  });

  it("decodes a plus-only nested form payload", () => {
    const text = BASE64("project+alpha");
    const keyword = (depth: 0 | 1 | 2): GuardConfig => ({
      ...config(depth),
      nda_keywords: ["project alpha"],
    });
    expect(scanText(text, keyword(1)).safe).toBe(true);
    expect(scanText(text, keyword(2)).safe).toBe(false);

    const created = createPseudonymizer(keyword(2));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const result = created.protectText("s", text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain("project+alpha");
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text });
  });

  it("keeps literal plus signs in nested URL decoding", () => {
    const text = BASE64("project+%61lpha");
    const keyword = (depth: 0 | 1 | 2): GuardConfig => ({
      ...config(depth),
      nda_keywords: ["project+alpha"],
    });
    expect(scanText(text, keyword(1)).safe).toBe(true);
    expect(scanText(text, keyword(2)).safe).toBe(false);
    const created = createPseudonymizer(keyword(2));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const result = created.protectText("s", text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text });
  });

  it("charges the nested decodes against the decode budget", () => {
    const payload = ["Q", "R", "S"].map((letter) => BASE64(`AKIA${letter.repeat(16)}`)).join(" ");
    const outer = BASE64(payload);
    // max_chars 60 => budget 120. The outer payload is 86 units and the three
    // inner payloads add 60 more, so the third inner decode must trip it.
    expect(scanTextWithDecoding(outer, config(1, 60)).budget_exceeded).toBe(false);
    const scan = scanTextWithDecoding(outer, config(2, 60));
    expect(scan.budget_exceeded).toBe(true);
    expect(scan.safe).toBe(false);
    expect(scan.findings.some((finding) => finding.type === "ENCODED")).toBe(true);
  });
});
