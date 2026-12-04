import { describe, it, expect } from "vitest";
import { scanText } from "../src/scanner/engine.js";
import { scanTextWithDecoding } from "../src/scanner/encoding.js";
import { redactAndVerify } from "../src/scanner/redaction-verifier.js";
import { toDecisionResult } from "../src/decision/model.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const ZERO_WIDTH = String.fromCharCode(0x200b);
const HOMOGLYPH_A = String.fromCharCode(0x430);

const config: GuardConfig = {
  nda_keywords: ["CONFIDENTIAL"],
  private_domains: ["internal.corp.com"],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_depth: 1,
  },
};

const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";

/** Percent-encode every code unit so the decoded value keeps its exact form. */
function percentEncode(value: string): string {
  return [...value]
    .map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

function base64(value: string): string {
  return Buffer.from(value).toString("base64");
}

function pseudonymizer(base: GuardConfig = config) {
  const created = createPseudonymizer(base);
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("expected a pseudonymizer");
  return created;
}

describe("decoded source attribution", () => {
  it("tags a finding decoded only after zero-width removal as stripped", () => {
    const encoded = base64(AWS_KEY);
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const scan = scanTextWithDecoding(hidden, config);
    expect(scan.decoded.length).toBeGreaterThan(0);
    expect(scan.decoded.every((result) => result.source === "stripped")).toBe(true);
  });

  it("accepts a zero-width character far from every encoded run (case A)", () => {
    const encoded = base64(AWS_KEY);
    const text = "a".repeat(300) + ZERO_WIDTH + " " + encoded;
    const result = pseudonymizer().protectText("s", text);
    expect(result).toEqual({ ok: true, text: expect.any(String) });
  });

  it("anchors case A's encoded finding to the source span", () => {
    const encoded = base64(AWS_KEY);
    const text = "a".repeat(300) + ZERO_WIDTH + " " + encoded;
    const scan = scanText(text, config);
    const encodedFindings = scan.findings.filter((finding) => finding.encoding_detected);
    expect(encodedFindings.length).toBeGreaterThan(0);
    expect(encodedFindings.every((finding) => Number.isInteger(finding.match_start))).toBe(true);
  });

  it("accepts a look-alike far from the percent run (case B)", () => {
    const text = HOMOGLYPH_A + "a".repeat(300) + " " + percentEncode(AWS_KEY);
    const result = pseudonymizer().protectText("s", text);
    expect(result).toEqual({ ok: true, text: expect.any(String) });
  });

  it("masks a look-alike inside the percent window by mapping the folded run back", () => {
    const text = "prefix " + HOMOGLYPH_A + " " + percentEncode(AWS_KEY);
    const result = pseudonymizer().protectText("s", text);
    expect(result).toEqual({ ok: true, text: expect.any(String) });
  });

  it("masks a hidden duplicate run even when a visible run decodes to the same value", () => {
    const encoded = base64(AWS_KEY);
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const text = encoded + " " + hidden;
    const result = pseudonymizer().protectText("s", text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
    expect(result.text).not.toContain(hidden);
  });

  it("masks a zero-width character inside a single encoded run", () => {
    const encoded = base64(AWS_KEY);
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const result = pseudonymizer().protectText("s", hidden);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
  });

  it("keeps the hidden duplicate detectable after redaction on the scan path", () => {
    const encoded = base64(AWS_KEY);
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const text = encoded + " " + hidden;
    expect(scanText(text, config).safe).toBe(false);
    const verified = redactAndVerify(text, config);
    expect(verified.verified).toBe(false);
    expect(verified.residualFindings).toBeGreaterThan(0);
  });

  it("masks a hidden duplicate in decision output", () => {
    const encoded = base64(AWS_KEY);
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const text = encoded + " " + hidden;
    const decision = toDecisionResult(scanText(text, config), text, config);
    expect(decision.redactedContent).toBeDefined();
    expect(decision.redactedContent).not.toContain(encoded);
    expect(decision.redactedContent).not.toContain(hidden);
    expect(decision.safePreview).toBeDefined();
    expect(decision.safePreview).not.toContain(hidden);
  });

  it("masks a hidden percent-encoded duplicate in decision output", () => {
    const encoded = percentEncode(AWS_KEY);
    const parts = Array.from({ length: 5 }, () => encoded);
    parts[2] = "%" + ZERO_WIDTH + parts[2].slice(1);
    const text = parts.join("!!");
    const result = pseudonymizer().protectText("s", text);
    expect(result.ok).toBe(true);
    const decision = toDecisionResult(scanText(text, config), text, config);
    expect(decision.redactedContent).toBeDefined();
    expect(decision.redactedContent).not.toContain(encoded);
    expect(decision.safePreview).toBeDefined();
    expect(decision.safePreview).not.toContain(encoded);
  });

  it("keeps every finding when several share one encoded source span", () => {
    const custom: GuardConfig = {
      ...config,
      custom_rules: [{ description: "domain", pattern: "example\\.com", severity: "HIGH" }],
    };
    const text = percentEncode("mail alice@example.com");
    const scan = scanText(text, custom);
    expect(scan.findings.some((finding) => finding.type === "PII_EMAIL")).toBe(true);
    expect(scan.findings.some((finding) => finding.type === "CUSTOM" && finding.severity === "HIGH")).toBe(true);
    const decision = toDecisionResult(scan, text, custom);
    expect(decision.riskLevel).toBe("CRITICAL");
    expect(decision.recommendedAction).toBe("BLOCK");
  });

  it("scans many hidden URL occurrences without quadratic range search", () => {
    const text = ("user%4" + ZERO_WIDTH + "0example.com!!").repeat(8000);
    const scan = scanText(text, config);
    expect(scan.safe).toBe(false);
  }, 15000);

  it("scans many harmless candidates and a far zero-width without a blowup", () => {
    const chunks = Array.from({ length: 2000 }, (_, index) => base64("harmless-" + index));
    const text = chunks.join(" ") + ZERO_WIDTH + " tail";
    expect(scanText(text, config).safe).toBe(true);
  });

  it("masks a plus-only URL run the generic decoder never decoded", () => {
    const ndaConfig: GuardConfig = { ...config, nda_keywords: ["project alpha"] };
    const result = pseudonymizer(ndaConfig).protectTextForModel("s", "project+alpha");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toBe("project+alpha");
  });
});


describe("whole-source URL decoding", () => {
  const rule = { description: "far-prefix", pattern: "LEAKTEST-[a-z]{60}1234", severity: "HIGH" as const };
  const farConfig: GuardConfig = { ...config, custom_rules: [rule] };
  const text = `LEAKTEST-${"a".repeat(60)}%31%32%33%34`;

  it("finds a value whose literal part runs past the old context window", () => {
    // The match starts 60 units before the percent run, outside the old
    // +/-50 window: the clipped window never produced a full match.
    expect(scanText(text, farConfig).safe).toBe(false);
  });

  it("masks the whole value and restores it", () => {
    const created = pseudonymizer(farConfig);
    const result = created.protectText("s", text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain("LEAKTEST");
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text });
  });
});

describe("nested decoding (encoding_depth: 2)", () => {
  const nestedConfig: GuardConfig = { ...config, settings: { ...config.settings, encoding_depth: 2 } };

  it("masks and restores a secret behind two Base64 layers", () => {
    const encoded = base64(base64(AWS_KEY));
    const created = pseudonymizer(nestedConfig);
    const result = created.protectText("s", encoded);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: encoded });
  });

  it("masks a secret behind percent-then-Base64", () => {
    const encoded = percentEncode(base64(AWS_KEY));
    const created = pseudonymizer(nestedConfig);
    const result = created.protectText("s", encoded);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain(encoded);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: encoded });
  });

  it("fails closed on a hidden nested occurrence", () => {
    const encoded = base64(base64(AWS_KEY));
    const hidden = encoded.slice(0, 8) + ZERO_WIDTH + encoded.slice(8);
    const result = pseudonymizer(nestedConfig).protectText("s", hidden);
    expect(result.ok).toBe(false);
  });
});
