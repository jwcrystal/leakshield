import { describe, it, expect } from "vitest";
import { scanText } from "../src/scanner/engine.js";
import { scanTextWithDecoding } from "../src/scanner/encoding.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import { toDecisionResult } from "../src/decision/model.js";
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
  it("fails closed when overlapping URL windows exceed the budget", () => {
    // 200 percent runs with distinct neighbours: each gets a valid +/-50
    // window, so the decoded payload is far larger than 2 x max_chars.
    let text = "";
    for (let i = 0; i < 200; i += 1) {
      text += "%41" + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(65 + (i % 26));
    }
    const scan = scanText(text, config);
    expect(scan.safe).toBe(false);
    expect(scan.findings.some((finding) => finding.type === "ENCODED")).toBe(true);

    const direct = scanTextWithDecoding(text, config);
    expect(direct.budget_exceeded).toBe(true);
    expect(direct.safe).toBe(false);
    expect(direct.findings.some((finding) => finding.type === "ENCODED")).toBe(true);
    // The locator shares the budget: after exhaustion it must not return
    // partial runs for masking.
    expect(direct.runs).toHaveLength(0);

    const created = createPseudonymizer(config);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.protectTextForModel("s", text)).toEqual({ ok: false, reason: "decode_budget" });

    const decision = toDecisionResult(scan, text, config);
    expect(decision.redactedContent).toBeUndefined();
    expect(decision.safePreview).toBeUndefined();
  });

  it("does not trip the budget on a small percent-encoded value", () => {
    const text = "token=%41%42%43";
    expect(scanText(text, config).safe).toBe(true);
  });
});
