/**
 * Masking the first character of an scp-style Git remote.
 *
 * `user@host:path` is a transport, so the email rule deliberately skips the
 * `user@host` half. Masking a sensitive first path segment replaces it with an
 * issued placeholder (`[SGP2:…]`), and the scp path-start check used to stop
 * recognising the remote. The rescan then read `user@host` as a newly appeared
 * PII_EMAIL and refused the whole request with residual_sensitive_content,
 * although every original finding had been masked.
 */
import { describe, expect, it } from "vitest";
import { createPseudonymizer } from "../src/decision/pseudonymization.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: ["project-hermes"],
  private_domains: [],
  custom_rules: [],
  settings: { max_chars: 200000, show_line_numbers: true, preview_length: 60 },
};

describe("masking an scp remote path", () => {
  it("does not refuse when the masked path start becomes a placeholder", () => {
    const created = createPseudonymizer(config);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const remote = "git@git.example.com:project-hermes/team/repo.git";
    const result = created.protectJsonForModel("s_scp_remote", {
      messages: [{ role: "user", content: remote }],
    });
    // Before the fix this returned residual_sensitive_content: masking
    // project-hermes made `git@git.example.com` look like an unmasked email.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const serialized = JSON.stringify(result.value);
    expect(serialized).not.toContain("project-hermes");
    // The public transport host stays readable (issue #34), and no email token
    // was minted for it.
    expect(serialized).toContain("git@git.example.com");
  });
});
