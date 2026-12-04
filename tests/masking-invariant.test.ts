/**
 * Property test for the one invariant the model boundary promises: when a
 * protection succeeds, every value the scanner found in the input is absent
 * from the output.
 *
 * This is deliberately independent of the core's own absence check — it
 * re-scans the input with the public scanner and looks for the same values in
 * the returned text. Randomised inputs exercise the re-mask loop, repeat
 * coverage and crossing-token splitting together.
 */

import { describe, expect, it } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import { scanText } from "../src/scanner/engine.js";
import type { GuardConfig } from "../src/types.js";

const CONFIG: GuardConfig = {
  nda_keywords: ["Wistron", "ProjectHermes"],
  private_domains: [],
  custom_rules: [
    { description: "artifact prefix q", pattern: "xQ", severity: "HIGH" },
    { description: "artifact after token q", pattern: "(?<=\\] )QZVerySensitiveTail", severity: "HIGH" },
    { description: "artifact prefix r", pattern: "xR", severity: "HIGH" },
    { description: "artifact after token r", pattern: "(?<=\\])RZOtherSensitiveTail", severity: "HIGH" },
    { description: "crossing artifact", pattern: "left \\[SGP2:[^\\]]*\\] right", severity: "MEDIUM" },
  ],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_depth: 1,
  },
};

const FRAGMENTS = [
  "Wistron",
  "ProjectHermes",
  "git@example.com:Wistron/repo.git",
  "left Wistron right",
  "xQZVerySensitiveTail",
  "QZVerySensitiveTail",
  "xRZOtherSensitiveTail",
  "RZOtherSensitiveTail",
  "alice@corp.example",
  "sk-Abcdef1234567890abcdef",
  " | ",
  " ",
  "\n",
  "plain prose",
];

/** Deterministic LCG: a failure is reproducible from its seed. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("model-boundary invariant", () => {
  it("never returns a text that still contains an input finding", () => {
    const created = createPseudonymizer(CONFIG);
    if (!created.ok) throw new Error("factory failed");
    const random = makeRandom(0x5eed);

    for (let iteration = 0; iteration < 150; iteration += 1) {
      const parts: string[] = [];
      const count = 1 + Math.floor(random() * 6);
      for (let index = 0; index < count; index += 1) {
        parts.push(FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] as string);
      }
      const input = parts.join("");
      const result = created.protectTextForModel("s", input);
      if (!result.ok) continue; // a refusal is safe; only accepted output is claimed clean
      const findings = scanText(input, CONFIG).findings;
      for (const finding of findings) {
        const value = finding.match_text;
        if (typeof value !== "string" || value.length < 4) continue;
        if ((finding as { unicode_detected?: unknown }).unicode_detected !== undefined) continue;
        expect(
          result.text.includes(value),
          `iteration ${iteration} leaked ${JSON.stringify(value)}: ${JSON.stringify(input)}`,
        ).toBe(false);
      }
    }
  });
});
