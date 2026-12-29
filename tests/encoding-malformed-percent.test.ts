import { describe, it, expect } from "vitest";
import { scanText } from "../src/scanner/engine.js";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

function config(depth: 0 | 1 | 2): GuardConfig {
  return {
    nda_keywords: [],
    private_domains: [],
    custom_rules: [],
    settings: { max_chars: 200000, show_line_numbers: false, preview_length: 60, encoding_depth: depth },
  };
}

/** Percent-encode every code unit so a bad escape cannot be split by text. */
function percentEncode(value: string): string {
  return [...value]
    .map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

describe("malformed percent escapes", () => {
  const key = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
  const encoded = percentEncode(`token=${key}`);

  it("does not let a bad leading byte hide the rest of the run", () => {
    expect(scanText(encoded, config(1)).safe).toBe(false);
    expect(scanText(`%FF${encoded}`, config(1)).safe).toBe(false);
  });

  it("does not let a bad byte in the middle hide the rest of the run", () => {
    const middle = `${encoded.slice(0, 6)}%FF${encoded.slice(6)}`;
    expect(scanText(middle, config(1)).safe).toBe(false);
    expect(scanText(middle, config(2)).safe).toBe(false);
  });

  it("protects a secret behind a bad leading escape", () => {
    const created = createPseudonymizer(config(1));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const result = created.protectText("s", `%FF${encoded}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(created.restoreText("s", result.text).ok).toBe(true);
  });
});
