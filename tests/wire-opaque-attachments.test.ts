/**
 * `withOpaqueAttachments` substitutes attachment parts with sentinels around a
 * masking transaction. It must restore the caller's input as well as the
 * protected result (the session guard compares the two to publish in place),
 * and a result that lost or changed a sentinel must fail closed.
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
    const result = withOpaqueAttachments("allow", body, (input) =>
      JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
    );

    expect(contentOf(body)[1]).toBe(attachment);
    expect(contentOf(result)[1]).toEqual(attachment);
  });

  it("fails closed when the result changed a sentinel", () => {
    const body = bodyWithAttachment({ type: "media", media: { source: "x" } });
    expect(() =>
      withOpaqueAttachments("allow", body, (input) => {
        const copy = structuredClone(input) as Record<string, unknown>;
        contentOf(copy)[1] = "changed";
        return copy;
      }),
    ).toThrow(MASK_FAILURE);
  });

  it("fails closed when the result dropped a sentinel", () => {
    const body = bodyWithAttachment({ type: "media", media: { source: "x" } });
    expect(() =>
      withOpaqueAttachments("allow", body, (input) => {
        const copy = structuredClone(input) as Record<string, unknown>;
        contentOf(copy).splice(1, 1);
        return copy;
      }),
    ).toThrow(MASK_FAILURE);
  });
});
