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

function harness(use = config) {
  const sent: string[] = [];
  const fetchImpl = (async (input: Request) => {
    sent.push(await input.text());
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const proxy = createClaudeCodeProxy({ config: use, fetch: fetchImpl, log: () => {} });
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

describe("Claude Code proxy: review findings", () => {
  const phrases = (...nda_keywords: string[]) => ({ ...config, nda_keywords }) as typeof config;

  it.each([[0, 1], [1, 0]])("masks the key next to another masked value in the same name (order %i %i)", async (...order) => {
    const { send, proxy } = harness(phrases("confidential"));
    const prompt = `Plan ${AWS} confidential`;
    const blocks = [reminder(prompt), prompt];
    expect((await send(order.map((i) => blocks[i]))).toLowerCase()).not.toContain("q7vr2mx9");
    proxy.dispose();
  });

  it("masks the key when a placeholder already follows it in the name", async () => {
    const { send, proxy } = harness();
    const marker = `${PSEUDONYM_TOKEN_PREFIX_V2}API_KEY-abcd-efgh-ijkl]`;
    const body = await send([`key ${AWS}`, `plans/key-${AWS.toLowerCase()}-${marker}-cryptic-pine.md`]);
    expect(body).not.toContain("q7vr2mx9");
    expect(body).toContain(marker);
    proxy.dispose();
  });

  it.each([[0, 1], [1, 0]])("masks the part of a phrase that the fourth word leaves (order %i %i)", async (...order) => {
    const { send, proxy } = harness(phrases("Fox9 Orange78"));
    const prompt = "Draft the plan Fox9 Orange78";
    expect(slug(prompt)).toBe("draft-the-plan-fox9");
    const blocks = [reminder(prompt), prompt];
    expect(await send(order.map((i) => blocks[i]))).not.toContain("fox9");
    proxy.dispose();
  });

  it("does not take a cut part for a value of its own in later requests", async () => {
    const { send, proxy } = harness(phrases("ReadQ7vR2mX9pL4K"));
    const first = await send(["about ReadQ7vR2mX9pL4K", "plans/abcdefghij-abcdefghij-abcdefghijklm-read-cryptic-pine.md"]);
    expect(first).not.toContain("-read-");
    const text = "docs/readme.md docs/threading.md docs/breadcrumbs.md docs/reader-guide.mdx docs/read.md";
    expect(await send([text])).toContain(text);
    proxy.dispose();
  });

  it("learns the word cuts of a value whose slug another spelling already has", async () => {
    const { send, proxy } = harness(phrases("Fox9_Orange78", "Fox9 Orange78"));
    await send(["about Fox9_Orange78"]);
    expect(await send(["plans/draft-the-plan-fox9-cryptic-pine.md", "Draft the plan Fox9 Orange78"])).not.toContain("fox9");
    proxy.dispose();
  });

  it("masks the first word of a phrase although a colon follows it", async () => {
    const { send, proxy } = harness(phrases("Fox9: Orange78"));
    const prompt = "Draft the plan Fox9: Orange78";
    expect(slug(prompt)).toBe("draft-the-plan-fox9");
    expect(await send([reminder(prompt), prompt])).not.toContain("fox9");
    // The prompt is gone: only the session still knows the value.
    expect(await send([reminder(prompt)])).not.toContain("fox9");
    proxy.dispose();
  });

  it("compares a cut part once it is detected as a value of its own", async () => {
    const { send, proxy } = harness({
      ...phrases("Vexo9Q7vR2mX9pL4K"),
      custom_rules: [{ description: "codename", pattern: "(?<=Project codename: )vexo9\\b", severity: "HIGH" }],
    } as unknown as typeof config);
    const cut = await send(["plans/abcdefghij-abcdefghij-abcdefghijkl-vexo9-cryptic-pine.md", "Vexo9Q7vR2mX9pL4K"]);
    expect(cut).not.toContain("vexo9");
    expect(await send(["Project codename: vexo9"])).not.toContain("vexo9");
    expect(await send(["plans/draft-the-plan-vexo9-cryptic-pine.md"])).not.toContain("vexo9");
    proxy.dispose();
  });

  it("masks a short remainder in the plan name of a subagent", async () => {
    const { send, proxy } = harness();
    const name = "plans/abcdefghij-abcdefghij-abcdefghijklm-akia-cryptic-pine-agent-a87177f.md";
    expect(await send([`key ${AWS}`, name])).not.toContain("-akia-");
    proxy.dispose();
  });

  it.each([
    ["my password: Hq7Vr2Mx9pTz", "docs/administrator-postgresql-database-password-reset-instructions.md"],
    ["my password: Hq7Vr2Mx9pTz", "docs/admin-guide-postgresql-login-password-reset-instructions.md docs/postgresql-database-guide-for-password-reset-instructions.md"],
    [`aws_secret_access_key = ${"Q7vR2mX9pL4kT8wN3zB6".repeat(2)}`, "docs/aws-secret-access-key-rotation.md docs/aws-secret-access-key-quota.md"],
  ])("does not mask the label of a value in an ordinary name (%#)", async (prompt, text) => {
    const { send, proxy } = harness();
    const body = await send([prompt, text]);
    expect(body).not.toContain(prompt);
    expect(body).toContain(text);
    proxy.dispose();
  });

  it("still masks a start that is a label for one value and private for another", async () => {
    const { send, proxy } = harness(phrases("PasswordQ7vR2mX9pL4K"));
    const body = await send(["my password: Hq7Vr2Mx9pTz and PasswordQ7vR2mX9pL4K", "plans/abcdefghij-abcdefghij-abcdefg-password-cryptic-pine.md"]);
    expect(body).not.toContain("-password-cryptic");
    proxy.dispose();
  });

  it("masks what a cut leaves of the secret after its label", async () => {
    const { send, proxy } = harness();
    const prompt = "remember the administrator password=Hq7Vr2Mx9pTz";
    expect(slug(prompt)).toBe("remember-the-administrator-password-hq7v");
    expect(await send([reminder(prompt), prompt])).not.toContain("hq7v");
    proxy.dispose();
  });

  it("ignores names with a longer extension", async () => {
    const { send, proxy } = harness();
    const text = `docs/${AWS.toLowerCase()}.mdx`;
    expect(await send([`key ${AWS}`, text])).toContain(text);
    proxy.dispose();
  });

  it("does not mask a label in a name that looks like a plan", async () => {
    const { send, proxy } = harness();
    const text = "docs/password-reset-guide.md docs/my-password-lazy-fox.md";
    expect(await send(["my password: Hq7Vr2Mx9pTz", text])).toContain(text);
    proxy.dispose();
  });
});

describe("slug index", () => {
  it("finds the cut although the next random word starts like the value goes on", () => {
    const index = new SlugIndex();
    index.add("Abcd_Efgh_Lmnopq", "SECRET");
    const before = "abcdefghij-abcdefghij-abcdefgh-";
    expect(index.matches(`${before}abcd-efgh-lazy-fox.md`)).toEqual([{ start: 31, end: 40, type: "SECRET" }]);
  });

  it("masks a value inside a word of a plan name only", () => {
    const index = new SlugIndex();
    index.add("Acme", "NDA_KEYWORD");
    expect(index.matches("myacmecorp-lazy-fox.md")).toHaveLength(1);
    expect(index.matches("myacmecorp.md")).toEqual([]);
  });

  it("does not slow down with many values that share their start", () => {
    const index = new SlugIndex();
    for (let i = 0; i < 4_096; i += 1) index.add(`AKIA${i.toString(36).toUpperCase().padStart(4, "0")}MX9PL4KT8WNQ`, "API_KEY");
    const text = "docs/akia-release-notes.md\n".repeat(300_000); // about 8 MB
    const started = Date.now();
    expect(index.matches(text)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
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
