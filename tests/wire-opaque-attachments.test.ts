/**
 * `withOpaqueAttachments` substitutes the attachment parts its caller found at
 * validated positions with sentinels around a masking transaction. It must
 * restore the caller's input as well as the protected result (the session
 * guard compares the two to publish in place), only touch the records it was
 * given, and fail closed when a result lost or changed a sentinel.
 */

import { describe, expect, it } from "vitest";
import { withOpaqueAttachments } from "../src/core/wire.js";

const MASK_FAILURE = "LeakShield blocked the request because it could not be masked safely.";

function bodyWithAttachment(attachment: Record<string, unknown>): Record<string, unknown> {
  return { messages: [{ role: "user", content: [{ type: "text", text: "hi" }, attachment] }] };
}

function contentOf(value: Record<string, unknown>): Array<unknown> {
  const messages = value.messages as Array<{ content: Array<unknown> }>;
  return messages[0]!.content;
}

describe("withOpaqueAttachments", () => {
  it("restores the input body as well as the result", () => {
    const attachment = { type: "media", media: { source: { type: "base64", data: "aGVsbG8=" } } };
    const body = bodyWithAttachment(attachment);
    const result = withOpaqueAttachments("allow", body, [attachment], (input) =>
      JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
    );

    expect(contentOf(body)[1]).toBe(attachment);
    expect(contentOf(result)[1]).toEqual(attachment);
  });

  it("leaves attachment-shaped records outside the given positions to masking", () => {
    const attachment = { type: "media", media: { source: "x" } };
    const lookalike = { type: "image_url", note: "ordinary" };
    const body = bodyWithAttachment(attachment);
    body.options = lookalike;

    withOpaqueAttachments("allow", body, [attachment], (input) => {
      // A record the caller did not place is not made opaque by its shape.
      expect((input as Record<string, unknown>).options).toBe(lookalike);
      return input;
    });
  });

  it("fails closed when the result changed a sentinel", () => {
    const attachment = { type: "media", media: { source: "x" } };
    const body = bodyWithAttachment(attachment);
    expect(() =>
      withOpaqueAttachments("allow", body, [attachment], (input) => {
        const copy = structuredClone(input) as Record<string, unknown>;
        contentOf(copy)[1] = "changed";
        return copy;
      }),
    ).toThrow(MASK_FAILURE);
  });

  it("fails closed when the result dropped a sentinel", () => {
    const attachment = { type: "media", media: { source: "x" } };
    const body = bodyWithAttachment(attachment);
    expect(() =>
      withOpaqueAttachments("allow", body, [attachment], (input) => {
        const copy = structuredClone(input) as Record<string, unknown>;
        contentOf(copy).splice(1, 1);
        return copy;
      }),
    ).toThrow(MASK_FAILURE);
  });
});
