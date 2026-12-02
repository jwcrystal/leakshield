/**
 * `LEAKSHIELD_PI_ATTACHMENTS` parsing: the pi adapter has no plugin-options
 * channel, so the policy comes from the environment and an invalid value must
 * refuse to load instead of silently picking a policy.
 */

import { describe, expect, it } from "vitest";
import { PI_ATTACHMENTS_ENV, piAttachmentsPolicy } from "../src/adapters/pi/attachments.js";

describe("pi attachment policy", () => {
  it("defaults to block", () => {
    expect(piAttachmentsPolicy({})).toBe("block");
    expect(piAttachmentsPolicy({ [PI_ATTACHMENTS_ENV]: "" })).toBe("block");
    expect(piAttachmentsPolicy({ [PI_ATTACHMENTS_ENV]: "   " })).toBe("block");
  });

  it("reads block and allow case-insensitively", () => {
    expect(piAttachmentsPolicy({ [PI_ATTACHMENTS_ENV]: "block" })).toBe("block");
    expect(piAttachmentsPolicy({ [PI_ATTACHMENTS_ENV]: " ALLOW " })).toBe("allow");
  });

  it("refuses an unknown value", () => {
    expect(() => piAttachmentsPolicy({ [PI_ATTACHMENTS_ENV]: "maybe" })).toThrow(
      `${PI_ATTACHMENTS_ENV} must be "block" or "allow"`,
    );
  });
});
