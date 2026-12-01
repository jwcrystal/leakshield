import { describe, expect, it } from "vitest";
import { restoreChatCompletionsResponse, type TransportMaskingService } from "../src/core/wire.js";

const service = {
  maxBodyBytes: 8 * 1024 * 1024,
  protectJsonForModel: () => ({ ok: true, value: {} }),
  restoreText: (_sessionID: string, text: string) => ({ ok: true, text }),
  restoreTextForDisplay: (_sessionID: string, text: string) => ({ ok: true, text }),
  detectSensitive: () => false,
  isStructuralIdentifierSafe: () => true,
  transportDetectSensitive: () => false,
  isTransportIdentifierSafe: () => true,
  attachmentsPolicy: "block",
  anthropicThinking: "refuse",
} as unknown as TransportMaskingService;

const reply = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("response read cap", () => {
  it("keeps the fixed 4 MiB cap even when the request cap is higher", async () => {
    await expect(restoreChatCompletionsResponse(service, "s", reply("x".repeat(4 * 1024 * 1024))))
      .rejects.toThrow("could not restore safely");
  });

  it("restores a response under the cap", async () => {
    await expect(restoreChatCompletionsResponse(service, "s", reply("safe")))
      .resolves.toBeInstanceOf(Response);
  });
});
