import { describe, it, expect } from "vitest";
import { scanText } from "../src/scanner/engine.js";
import { scanTextWithDecoding } from "../src/scanner/encoding.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: ["CONFIDENTIAL"],
  private_domains: ["internal.corp.com"],
  custom_rules: [],
  settings: {
    max_chars: 1000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_detection: true,
  },
};

describe("decode budget", () => {
  it("fails closed when candidate decodes exceed the budget", () => {
    // max_chars is 10, so the decode budget is 20 units. Candidate detection
    // runs over the whole source even though the scans are truncated, so the
    // base64 payloads are decoded and charged before the budget stops them.
    const tiny = { ...config, settings: { ...config.settings, max_chars: 10 } };
    const one = Buffer.from("leakshield budget payload one").toString("base64");
    const two = Buffer.from("leakshield budget payload two").toString("base64");
    const text = `${one} ${two}`;
    const direct = scanTextWithDecoding(text, tiny);
    expect(direct.budget_exceeded).toBe(true);
    expect(direct.safe).toBe(false);
    expect(direct.findings.some((finding) => finding.type === "ENCODED")).toBe(true);
    // The locator shares the budget: after exhaustion it returns no partial
    // runs for masking.
    expect(direct.runs).toHaveLength(0);
    const scan = scanText(text, tiny);
    expect(scan.safe).toBe(false);
    expect(scan.findings.some((finding) => finding.type === "ENCODED")).toBe(true);
  });
  it("does not charge the structural whole-source URL view", () => {
    // Three distinct sources (raw, stripped, folded) and a percent run: each
    // URL view is about the source length, which used to exceed the budget and
    // refuse a legitimate large text.
    const cfg = { ...config, settings: { ...config.settings, max_chars: 400 } };
    const text = `${"a".repeat(150)}\u200b%41${"\u0430".repeat(150)}`;
    expect(scanTextWithDecoding(text, cfg).budget_exceeded).toBe(false);
  });
  it("does not trip the budget on a small percent-encoded value", () => {
    const text = "token=%41%42%43";
    expect(scanText(text, config).safe).toBe(true);
  });
});
