// Component under test: masking of file names derived from the user's prompt.
// Claude Code names a plan file after the first four words of the prompt:
// lower case, every other character as "-", cut at 40 characters, then two
// random words (measured on 2.1.358). A value pasted there reaches the request
// in a spelling the detectors do not know.
import { describe, expect, it } from "vitest";
import { createClaudeCodeProxy } from "../src/adapters/claude-code/proxy.js";
import { loadConfig } from "../src/config/loader.js";
import { createPseudonymizer, PSEUDONYM_TOKEN_PREFIX_V2 } from "../src/decision/pseudonymization.js";
import { SlugIndex } from "../src/decision/slug-file-names.js";

const config = loadConfig(undefined, process.cwd());
const AWS = "AKIAQ7VR2MX9PL4KT8WN";
const GITHUB = "ghp_Q7vR2mX9pL4kT8wN3zB6yH1cF5dJ0sGaKe2x";
const GOOGLE = "AIzaSyQ7vR2mX9pL4kT8wN3zB6yH1cF5dJ0sGaK";

/** Claude Code's naming rule, without the random words. */
const slug = (prompt: string) =>
  prompt.split(/\s+/).slice(0, 4).join(" ").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "");
const reminder = (prompt: string) =>
  `No plan file exists yet. You should create your plan at /home/u/.claude/plans/${slug(prompt)}-cryptic-pine.md using the Write tool.`;

function harness() {
  const sent: string[] = [];
  const fetchImpl = (async (input: Request) => {
    sent.push(await input.text());
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const proxy = createClaudeCodeProxy({ config, fetch: fetchImpl, log: () => {} });
  const send = async (texts: string[], path = "/v1/messages") => {
    const response = await proxy.handle(new Request(`http://127.0.0.1:8787${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-claude-code-session-id": "sess-1" },
      body: JSON.stringify({
        model: "claude-test", max_tokens: 64,
        messages: [{ role: "user", content: texts.map((text) => ({ type: "text", text })) }],
      }),
    }));
    expect(response.status).toBe(200);
    return sent[sent.length - 1];
  };
  return { send, proxy };
}

describe("Claude Code proxy: plan file named after the prompt", () => {
  it.each([["AWS", AWS], ["GitHub", GITHUB], ["Google", GOOGLE]])("masks a %s key in the file name", async (_name, key) => {
    const prompt = `My key is ${key}. Remember it.`;
    expect(slug(prompt)).toContain("q7vr2mx9");
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const { send, proxy } = harness();
      const body = await send([prompt, reminder(prompt)], path);
      expect(body.toLowerCase()).not.toContain("q7vr2mx9");
      expect(body).toContain(`plans/my-key-is-${PSEUDONYM_TOKEN_PREFIX_V2}`);
      expect(body).toContain("-cryptic-pine.md");
      proxy.dispose();
    }
  });

  it("masks it when the file name comes before the prompt in the request", async () => {
    const { send, proxy } = harness();
    const prompt = `My key is ${AWS}`;
    expect((await send([reminder(prompt), prompt])).toLowerCase()).not.toContain("q7vr2mx9");
    proxy.dispose();
  });

  it("masks it in a later request that no longer holds the prompt", async () => {
    const { send, proxy } = harness();
    const prompt = `My key is ${GITHUB}`;
    await send([prompt]);
    expect((await send(["compacted", reminder(prompt)])).toLowerCase()).not.toContain("q7vr2mx9");
    proxy.dispose();
  });

  it("masks a value of which the cut left only a few characters", async () => {
    const { send, proxy } = harness();
    const prompt = `abcdefghij-abcdefghij-abcdefghi key:${AWS}`;
    expect(slug(prompt)).toMatch(/-akia$/);
    const body = await send([prompt, reminder(prompt)]);
    expect(body).not.toContain("akia");
    proxy.dispose();
  });

  it("leaves unrelated file names alone", async () => {
    const { send, proxy } = harness();
    const text = "See docs/akira-notes.md, akia-lazy-fox.md, plans/my-key-is-lazy-fox.md and README.md";
    expect(await send([`My key is ${AWS}`, text])).toContain(text);
    proxy.dispose();
  });
});

describe("Claude Code proxy: ordinary names next to a detected value", () => {
  it("does not mask a name that only shares the label of a value", async () => {
    const { send, proxy } = harness();
    const text = "See docs/password-reset.md and docs/password-policy-2026.md";
    const body = await send(["my password: Hq7Vr2Mx9pTz", text]);
    expect(body).not.toContain("Hq7Vr2Mx9pTz");
    expect(body).toContain(text);
    proxy.dispose();
  });

  it("masks a password that the file name holds", async () => {
    const { send, proxy } = harness();
    const prompt = "my password: Hq7Vr2Mx9pTz";
    expect(slug(prompt)).toContain("hq7vr2mx9ptz");
    expect((await send([prompt, reminder(prompt)])).toLowerCase()).not.toContain("hq7vr2");
    proxy.dispose();
  });
});

describe("slug index", () => {
  it("finds the cut although the next random word starts like the value goes on", () => {
    const index = new SlugIndex();
    index.add("Abcd_Efgh_Lmnopq", "SECRET");
    expect(index.matches("plans/key-abcd-efgh-lazy-fox.md")).toEqual([{ start: 10, end: 19, type: "SECRET" }]);
  });
});

describe("pseudonymizer: slug file names", () => {
  const protect = (options?: { slugFileNames?: boolean }) => {
    const service = createPseudonymizer(config, undefined, options);
    if (!service.ok) throw new Error("setup");
    const result = service.protectJsonForModel("s", [`key ${AWS}`, "plans/akiaq7vr2mx9pl4kt8wn-a-b.md"]);
    if (!result.ok) throw new Error(result.reason);
    return { service, name: (result.value as string[])[1] };
  };

  it("restores the file name as it was, not the original spelling of the value", () => {
    const { service, name } = protect({ slugFileNames: true });
    expect(name).not.toContain("akia");
    expect(service.restoreText("s", name)).toEqual({ ok: true, text: "plans/akiaq7vr2mx9pl4kt8wn-a-b.md" });
  });

  it("is off unless the host asks for it", () => {
    expect(protect().name).toBe("plans/akiaq7vr2mx9pl4kt8wn-a-b.md");
  });

  it("stays fast with many values and many file names", () => {
    const service = createPseudonymizer({ ...config, settings: { ...config.settings, max_chars: 400_000 } }, undefined, { slugFileNames: true });
    if (!service.ok) throw new Error("setup");
    const started = Date.now();
    const keys = Array.from({ length: 1_000 }, (_, i) => `AKIA${String(i).padStart(4, "2").replace(/[01]/g, "7")}MX9PL4KT8WNQ`.slice(0, 20));
    const names = Array.from({ length: 5_000 }, (_, i) => `docs/akia-akia-akia-note-${i}.md`);
    const result = service.protectJsonForModel("s", [keys.join(" "), names.join(" "), "a".repeat(300_000)]);
    expect(result.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
