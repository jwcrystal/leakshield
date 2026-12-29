import { describe, it, expect } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: ["CONFIDENTIAL"],
  private_domains: [],
  custom_rules: [{ description: "long-url", pattern: "https://\\S+", severity: "HIGH" }],
  settings: {
    max_chars: 200000,
    show_line_numbers: false,
    preview_length: 60,
    encoding_depth: 1,
  },
};

function pseudonymizer() {
  const created = createPseudonymizer(config);
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("expected a pseudonymizer");
  return created;
}

describe("URL context hazard", () => {
  it("accepts a crossing finding whose decoded span is inside a direct finding", () => {
    // The "+" turns into a space, so the reassembled URL finding ends before
    // the raw finding. The raw finding still contains the mapped span, so the
    // direct path can mask it; requiring an exact span/text match used to
    // refuse this as encoded_content.
    const created = pseudonymizer();
    const secret =
      created.protectText("s", "AKIA" + "ABCDEFGHIJKLMNOP");
    expect(secret.ok).toBe(true);
    if (!secret.ok) return;
    const text = `https://${secret.text}h/p?x=1+2`;

    const out = created.protectText("s", text);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.text).not.toContain("https://");
    expect(created.restoreText("s", out.text).ok).toBe(true);
  });
});
