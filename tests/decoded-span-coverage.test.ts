/**
 * A whole-source URL decode re-reports a literal value under a changed
 * delimiter: "+" becomes a space, so a GitHub noreply address
 * `<id>+<user>@users.noreply.github.com` decodes to a second email that the
 * direct scan never named. Its source span sits inside the direct finding, so
 * masking the direct finding covers it; attribution used to require an exact
 * match and refused the request as encoded_content.
 */

import { describe, expect, it } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import { toDecisionResult } from "../src/decision/model.js";
import { scanText, scanTextWithDecoding } from "../src/scanner/engine.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: [],
  private_domains: [],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_depth: 1,
  },
};

const ADDRESS = "123456789+user@users.noreply.github.com";
const FILLER = "ordinary changelog line\n".repeat(80);
// The malformed escape keeps the percent run from decoding to anything; it
// only activates the whole-source URL view that turns "+" into a space.
const PAYLOAD = `Author: ${ADDRESS}\n${FILLER}malformed escape %FF\n`;

function pseudonymizer() {
  const created = createPseudonymizer(config);
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("expected a pseudonymizer");
  return created;
}

describe("decoded span covered by a direct finding", () => {
  it("attributes a plus-decoded address inside the direct finding", () => {
    const scan = scanTextWithDecoding(PAYLOAD, config, { honorIgnoreDirectives: false });
    expect(scan.attributable).toBe(true);
  });

  it("masks the address and restores it instead of refusing encoded_content", () => {
    const created = pseudonymizer();
    const result = created.protectJsonForModel("s", { note: PAYLOAD });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const note = (result.value as { note: string }).note;
    expect(note).not.toContain(ADDRESS);
    expect(note).not.toContain("user@users.noreply.github.com");
    expect(created.restoreJson("s", result.value)).toEqual({
      ok: true,
      value: { note: PAYLOAD },
    });
  });

  it("fails closed when the covering direct finding exists only in the segment", () => {
    // A rule anchored to the segment start matches after an owned token, but
    // the full-string scan cannot match it there. Treating that segment-local
    // finding as coverage would leave `foo+bar` unmasked.
    const rules = [
      { description: "anchored-prefix", pattern: "^foo\\+bar", severity: "HIGH" as const },
      { description: "decoded-bar", pattern: "(?<=^foo )bar", severity: "HIGH" as const },
    ];
    const created = createPseudonymizer({ ...config, custom_rules: rules });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const issued = created.protectText("s", "sk-Abcdef1234567890abcdef");
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const payload = `${issued.text}foo+bar %62ob%40example%2Ecom`;
    expect(created.protectTextForModel("s", payload)).toEqual({
      ok: false,
      reason: "encoded_content",
    });
  });

  it("preserves a higher-severity decoded finding covered by a direct finding", () => {
    // The decoded HIGH finding has no run of its own; anchoring it to the
    // covering direct span keeps its severity in the scan decision.
    const rules = [
      { description: "low-prefix", pattern: "foo\\+bar", severity: "LOW" as const },
      { description: "high-bar", pattern: "(?<=foo )bar", severity: "HIGH" as const },
    ];
    const scanConfig = { ...config, custom_rules: rules };
    const text = "foo+bar %FF";

    const scan = scanText(text, scanConfig);
    expect(scan.findings.some((finding) => finding.severity === "HIGH")).toBe(true);

    const decision = toDecisionResult(scan, text, scanConfig);
    expect(decision.decision).toBe("CONFIRM");
    expect(decision.recommendedAction).toBe("BLOCK");
  });

  it("keeps decoded severity when a covering run does not retain the finding", () => {
    // The LOW rule also matches the decoded view, so its run covers the HIGH
    // finding's span without containing that finding. The HIGH evidence must
    // still be anchored to the covering direct span.
    const rules = [
      { description: "low-prefix", pattern: "foo[+ ]bar", severity: "LOW" as const },
      { description: "high-bar", pattern: "(?<=foo )bar", severity: "HIGH" as const },
    ];
    const scanConfig = { ...config, custom_rules: rules };
    const text = "foo+bar %FF";

    const scan = scanText(text, scanConfig);
    expect(scan.findings.some((finding) => finding.severity === "HIGH")).toBe(true);

    const decision = toDecisionResult(scan, text, scanConfig);
    expect(decision.decision).toBe("CONFIRM");
    expect(decision.recommendedAction).toBe("BLOCK");
  });

  it("does not duplicate a decoded finding already reported directly", () => {
    // The HIGH rule matches `bar` literally, so the decoded HIGH finding is
    // already represented by the original HIGH finding at its own span. Rule
    // order must not add a second copy at the outer LOW span.
    const rules = [
      { description: "low-prefix", pattern: "foo\\+bar", severity: "LOW" as const },
      { description: "high-bar", pattern: "bar", severity: "HIGH" as const },
    ];
    const text = "foo+bar %FF";

    for (const ordered of [rules, [rules[1], rules[0]]]) {
      const scanConfig = { ...config, custom_rules: ordered };
      const scan = scanText(text, scanConfig);
      expect(scan.findings).toHaveLength(2);
      expect(scan.findings.filter((finding) => finding.severity === "HIGH")).toHaveLength(1);
    }
  });
});
