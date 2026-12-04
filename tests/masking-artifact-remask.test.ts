/**
 * Masking can change the meaning of the text around it: a rule that found
 * nothing in the original input can match once a neighbour becomes a
 * placeholder. That finding is a substitution artifact, not evidence that the
 * original value survived, so the request must not be refused outright.
 *
 * Issue #189. The transport case (#188) is the narrow instance of the same
 * failure mode.
 */

import { describe, expect, it } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

function configWith(customRules: GuardConfig["custom_rules"]): GuardConfig {
  return {
    nda_keywords: ["Wistron"],
    private_domains: [],
    custom_rules: customRules,
    settings: {
      max_chars: 200000,
      show_line_numbers: true,
      preview_length: 60,
      encoding_depth: 1,
    },
  };
}

describe("masking-induced findings at the model boundary", () => {
  it("does not refuse a finding that only exists after substitution", () => {
    const created = createPseudonymizer(
      configWith([
        {
          // `@host:[` does not occur in the input; it appears only because the
          // masked path start opens with `[`. The rule is deliberately innocent:
          // nothing it matches is a sensitive value.
          description: "artifact probe",
          pattern: "@[A-Za-z.]+:\\[",
          severity: "MEDIUM",
        },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectTextForModel("s", "git@git.example.com:Wistron/repo.git");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain("Wistron");
  });

  it("masks every occurrence of a value the rescan discovered", () => {
    const created = createPseudonymizer(
      configWith([
        { description: "trigger", pattern: "SECRET", severity: "HIGH" },
        {
          // Matches only once `SECRET` has become a token ending in `]`.
          description: "after token",
          pattern: "(?<=\\])vaultvalue",
          severity: "MEDIUM",
        },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectTextForModel("s", "vaultvalue SECRETvaultvalue");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The first occurrence was never matched by a rule; the rescan discovered
    // the value through the second. Masking only the reported spot would leave
    // the first one in the output.
    expect(result.text).not.toContain("vaultvalue");
  });

  it("masks a duplicate whose spelling an earlier substitution destroyed", () => {
    const created = createPseudonymizer(
      configWith([
        { description: "prefix", pattern: "xQ", severity: "HIGH" },
        {
          // Only matches after a token and a space; the first occurrence of the
          // same value lost its `Q` to the `xQ` substitution.
          description: "after token",
          pattern: "(?<=\\] )QZVerySensitiveTail",
          severity: "HIGH",
        },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectTextForModel(
      "s",
      "xQZVerySensitiveTail | Wistron QZVerySensitiveTail",
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Searching the already-substituted string cannot see the duplicate, so
    // repeat coverage has to run against the source.
    expect(result.text).not.toContain("ZVerySensitiveTail");
  });

  it("applies the same source-level coverage across JSON strings", () => {
    const created = createPseudonymizer(
      configWith([
        { description: "prefix", pattern: "xQ", severity: "HIGH" },
        { description: "after token", pattern: "(?<=\\] )QZVerySensitiveTail", severity: "HIGH" },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectJsonForModel("s", {
      first: "xQZVerySensitiveTail",
      second: "Wistron QZVerySensitiveTail",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.stringify(result.value)).not.toContain("ZVerySensitiveTail");
  });

  it("fails closed when a later JSON string discovers a value only another retry could apply", () => {
    const created = createPseudonymizer(
      configWith([
        { description: "prefix q", pattern: "xQ", severity: "HIGH" },
        { description: "after token q", pattern: "(?<=\\] )QZVerySensitiveTail", severity: "HIGH" },
        { description: "prefix r", pattern: "xR", severity: "HIGH" },
        { description: "after token r", pattern: "(?<=\\])RZOtherSensitiveTail", severity: "HIGH" },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectJsonForModel("s", [
      "xRZOtherSensitiveTail",
      "QZVerySensitiveTailRZOtherSensitiveTail",
      "Wistron QZVerySensitiveTail",
    ]);

    // The second discovery happens only on the retry, after the first string
    // was built; accepting would leave `ZOtherSensitiveTail` visible.
    expect(result).toMatchObject({ ok: false, reason: "residual_sensitive_content" });
  });

  it("accepts a crossing artifact in a JSON string", () => {
    const created = createPseudonymizer(
      configWith([
        {
          description: "crossing artifact",
          pattern: "left \\[SGP2:[^\\]]*\\] right",
          severity: "MEDIUM",
        },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const input = ["left Wistron right"];
    const result = created.protectJsonForModel("s", input);

    // The artifact contains a freshly minted token, so it is not a discovery
    // that earlier strings need; refusing here would reject a maskable value.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(created.restoreJson("s", result.value)).toEqual({ ok: true, value: input });
  });

  it("splits a substitution-created finding around an intact token", () => {
    const created = createPseudonymizer(
      configWith([
        {
          // After `Wistron` is masked this matches `left [SGP2:…] right`; the
          // finding crosses the token and must be split, not refused.
          description: "crossing artifact",
          pattern: "left \\[SGP2:[^\\]]*\\] right",
          severity: "MEDIUM",
        },
      ]),
    );
    if (!created.ok) throw new Error("factory failed");

    const result = created.protectTextForModel("s", "left Wistron right");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Both non-token fragments are masked; the NDA token itself stays whole.
    expect(result.text.match(/\[SGP2:[^\]]+\]/g)).toHaveLength(3);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: "left Wistron right" });
  });
});
