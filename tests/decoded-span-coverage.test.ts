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
import { scanTextWithDecoding } from "../src/scanner/engine.js";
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
});
