/**
 * The token spans a layer hands to the scan belong to THAT representation.
 * These tests pin the boundary behaviour around shifted offsets, decoded
 * payloads and foreign markers: none of them may suppress a real finding or
 * corrupt a round trip.
 */

import { describe, expect, it } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const CONFIG: GuardConfig = {
  nda_keywords: ["Wistron"],
  private_domains: [],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    encoding_depth: 1,
  },
};

function service() {
  const created = createPseudonymizer(CONFIG);
  if (!created.ok) throw new Error("factory failed");
  return created;
}

describe("representation-local token spans", () => {
  it("keeps offsets correct after surrogate pairs", () => {
    const created = service();
    const input = "\u{1F600}\u{1F600} git@example.com:Wistron/repo.git";

    const result = created.protectTextForModel("s", input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).not.toContain("Wistron");
    expect(result.text.startsWith("\u{1F600}\u{1F600} git@example.com:[SGP2:")).toBe(true);
    expect(created.restoreText("s", result.text)).toEqual({ ok: true, text: input });
  });

  it("still masks an email that only exists after base64 decoding", () => {
    const created = service();
    const token = created.protectTextForModel("s", "Wistron");
    if (!token.ok) throw new Error("setup failed");
    const encoded = Buffer.from("alice@corp.example", "utf8").toString("base64");
    const input = `${token.text} ${encoded}`;

    const result = created.protectTextForModel("s", input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The payload became its own token; the source token stayed intact.
    expect(result.text.match(/\[SGP2:[^\]]+\]/g)).toHaveLength(2);
    // The encoded run restores to its source bytes, and the earlier token to
    // its original value.
    expect(created.restoreText("s", result.text)).toEqual({
      ok: true,
      text: `Wistron ${encoded}`,
    });
  });

  it("still masks an email that only exists after percent decoding", () => {
    const created = service();
    const token = created.protectTextForModel("s", "Wistron");
    if (!token.ok) throw new Error("setup failed");
    const input = `${token.text} %61%6c%69%63%65%40corp.example`;

    const result = created.protectTextForModel("s", input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text.match(/\[SGP2:[^\]]+\]/g)).toHaveLength(2);
    expect(created.restoreText("s", result.text)).toEqual({
      ok: true,
      text: "Wistron %61%6c%69%63%65%40corp.example",
    });
  });

  it("preserves a foreign marker while masking around it", () => {
    const created = service();
    const foreign = "[SGP2:FOREIGN-aaaa-bbbb-cccc]";
    const input = `${foreign} alice@corp.example`;

    const model = created.protectTextForModel("s", input);

    expect(model.ok).toBe(true);
    if (!model.ok) return;
    expect(model.text.startsWith(foreign)).toBe(true);
    expect(model.text).not.toContain("alice@corp.example");
    // Display restore reverses what the model was given and leaves the foreign
    // marker literal; the strict entry point refuses it as unknown.
    expect(created.restoreTextForDisplay("s", model.text)).toEqual({ ok: true, text: input });
    expect(created.restoreText("s", model.text)).toEqual({ ok: false, reason: "unknown_token" });
    // A lookalike marker grants no ownership to the strict entry point.
    expect(created.protectText("s", `${foreign} secret`)).toMatchObject({
      ok: false,
      reason: "unknown_token",
    });
  });
});
