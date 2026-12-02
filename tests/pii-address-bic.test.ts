import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactText, scanText } from "../src/scanner/engine.js";
import { createPseudonymizer, PSEUDONYM_TOKEN_PREFIX_V2 } from "../src/decision/pseudonymization.js";
import { createTransparentSessionGuard } from "../src/adapters/opencode/transparent.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: [],
  private_domains: [],
  custom_rules: [],
  settings: {
    max_chars: 200000,
    show_line_numbers: true,
    preview_length: 60,
    rule_overrides: { "address-tw": true, "address-en": true, "bic-swift": true },
  },
};

const findings = (text: string) => scanText(text, config).findings;
const types = (text: string) => findings(text).map((finding) => finding.type);

describe("opt-in 預設", () => {
  it("address-tw／address-en／bic-swift 預設關閉", () => {
    const off: GuardConfig = { ...config, settings: { ...config.settings, rule_overrides: {} } };
    const text = "台北市大安區忠孝東路四段123號 1600 Amphitheatre Parkway SWIFT: DEUTDEFF";
    const found = scanText(text, off).findings.filter(
      (finding) => finding.type === "PII_ADDRESS" || finding.type === "PII_BIC",
    );
    expect(found).toEqual([]);
  });
});

describe("address-tw（opt-in）", () => {
  it.each([
    "台北市大安區忠孝東路四段123號5樓",
    "臺中市西屯區台灣大道三段99號",
    "新竹縣竹北市光明六路10號",
    "高雄市苓雅區四維三路2號",
    "106台北市大安區忠孝東路四段123號",
    "台北市大安區忠孝東路四段123號之1",
  ])("完整地址會命中：%s", (text) => {
    expect(types(text)).toContain("PII_ADDRESS");
  });

  it("號之N 的尾段也會被整段遮罩", () => {
    const text = "台北市大安區忠孝東路四段123號之1";
    const finding = findings(text).find((item) => item.type === "PII_ADDRESS");
    expect(finding?.match_text).toBe(text);
    expect(redactText(text, config).redacted).toBe("[REDACTED_PII_ADDRESS]");
  });

  it.each([
    "台北市大安區",
    "台北市大安區忠孝東路",
    "忠孝東路四段123號",
    "2026-12-02",
    "address = server.address()",
  ])("不完整或非地址不會命中：%s", (text) => {
    expect(types(text)).not.toContain("PII_ADDRESS");
  });

  it("redactText 遮罩為 address placeholder", () => {
    const result = redactText("住址：台北市大安區忠孝東路四段123號5樓", config);
    expect(result.redacted).toContain("[REDACTED_PII_ADDRESS]");
    expect(result.redacted).not.toContain("忠孝東路四段123號");
  });
});

describe("address-en（opt-in）", () => {
  it.each([
    "1600 Amphitheatre Parkway",
    "10 Downing Street",
    "1 Macquarie Street",
    "221B Baker Street",
    "350 5th Avenue",
    "42 W 22nd Street",
  ])("完整英文街道地址會命中：%s", (text) => {
    expect(types(text)).toContain("PII_ADDRESS");
  });

  it.each([
    "123 Main",
    "Main Street",
    "Street Fighter",
    "address = server.address()",
    "No. 5, Section 2",
    "307 unit tests green",
    "946 unit tests green",
  ])("不完整或非地址不會命中：%s", (text) => {
    expect(types(text)).not.toContain("PII_ADDRESS");
  });

  it("與 HIGH secret 重疊時不會留下原值", () => {
    const key = `sk-${"a".repeat(32)}`;
    const text = `10 ${key} Street`;
    expect(types(text)).toContain("PII_ADDRESS");
    expect(types(text)).toContain("API_KEY");
    const result = redactText(text, config);
    expect(result.redacted).not.toContain(key);
  });
});

describe("bic-swift（opt-in）", () => {
  it.each([
    "SWIFT: DEUTDEFF",
    "BIC: NEDSZAJJ",
    "Bank Identifier Code: CHASUS33",
    "DEUTDEFF500",
    "SWIFT: DEUTDEFFXXX",
  ])("合法 BIC 會命中：%s", (text) => {
    expect(types(text)).toContain("PII_BIC");
  });

  it.each([
    "DEUTDEFF",
    "SWIFT: DEUTXXFF",
    "SWIFT: ABCDEFZZ",
    "deutdeff",
    "ABCDEFGH",
    "PLACEHOLDER",
    "DEUTDEFFXXX",
    "SWIFT: DEUTDEFF5",
    "NOTBIC: PLACEHOLDER",
    "NOTSWIFT: DEUTDEFF",
  ])("未標示 8 碼、國碼錯誤或形狀不符不會命中：%s", (text) => {
    expect(types(text)).not.toContain("PII_BIC");
  });

  it("redactText 遮罩為 BIC placeholder", () => {
    const result = redactText("SWIFT: DEUTDEFF", config);
    expect(result.redacted).toContain("[REDACTED_PII_BIC]");
    expect(result.redacted).not.toContain("DEUTDEFF");
  });
});

describe("runtime pseudonymization（opt-in 規則）", () => {
  it("address／BIC 可以還原", () => {
    const ps = createPseudonymizer(config);
    expect(ps.ok).toBe(true);
    if (!ps.ok) return;
    const text = "addr 台北市大安區忠孝東路四段123號 SWIFT: DEUTDEFF";
    const protectedText = ps.protectText("addr-roundtrip", text);
    expect(protectedText.ok).toBe(true);
    if (!protectedText.ok) return;
    expect(protectedText.text).toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}PII_ADDRESS-`);
    expect(protectedText.text).toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}PII_BIC-`);
    expect(ps.restoreText("addr-roundtrip", protectedText.text)).toEqual({ ok: true, text });
  });

  it("HIGH secret 類別優先於 address", () => {
    const ps = createPseudonymizer(config);
    expect(ps.ok).toBe(true);
    if (!ps.ok) return;
    const key = `sk-${"a".repeat(32)}`;
    const text = `10 ${key} Street`;
    const protectedText = ps.protectText("addr-secret", text);
    expect(protectedText.ok).toBe(true);
    if (!protectedText.ok) return;
    expect(protectedText.text).toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}API_KEY-`);
    expect(protectedText.text).not.toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}PII_ADDRESS-`);
    expect(ps.restoreText("addr-secret", protectedText.text)).toEqual({ ok: true, text });
  });
});

async function wireGuard() {
  const hooks = new Map<string, (event: unknown) => unknown>();
  const hookFor = (domain: string) => async (name: string, callback: unknown) => {
    hooks.set(`${domain}:${name}`, callback as (event: unknown) => unknown);
    return { dispose: async () => undefined };
  };
  const guard = createTransparentSessionGuard(config, "block");
  await guard.setup({
    session: { hook: hookFor("session") },
    aisdk: { hook: hookFor("aisdk") },
    tool: { hook: hookFor("tool") },
  } as never);
  const hook = (name: string) => {
    const hit = hooks.get(name);
    if (!hit) throw new Error(`missing hook ${name}`);
    return async (event: unknown) => hit(event);
  };
  return { guard, hook };
}

describe("provider boundary", () => {
  it("Chat Completions body 只看到 token", async () => {
    const { guard, hook } = await wireGuard();
    const request = new Request("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4",
        messages: [{ role: "user", content: "住址：台北市大安區忠孝東路四段123號 SWIFT: DEUTDEFF" }],
      }),
    });
    const event = { sessionID: "wire-address-bic", kind: "primary", request };
    await hook("session:http.request")(event);
    const body = await (event.request as Request).clone().text();
    expect(body).toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}PII_ADDRESS-`);
    expect(body).toContain(`${PSEUDONYM_TOKEN_PREFIX_V2}PII_BIC-`);
    expect(body).not.toContain("忠孝東路");
    expect(body).not.toContain("DEUTDEFF");
    await guard.dispose();
  });
});

describe("repo corpus", () => {
  function files(dir: string, ext: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return files(path, ext);
      return entry.isFile() && entry.name.endsWith(ext) ? [path] : [];
    });
  }

  it("src／docs／config／README 沒有未解釋的 address/BIC 命中", () => {
    const srcFiles = files(join(process.cwd(), "src"), ".ts");
    const docFiles = files(join(process.cwd(), "docs"), ".md");
    const configFiles = files(join(process.cwd(), "config"), ".yaml");
    expect(srcFiles.length).toBeGreaterThan(50);
    expect(docFiles.length).toBeGreaterThan(50);
    expect(configFiles.length).toBeGreaterThan(0);
    const targets = [
      ...srcFiles,
      ...docFiles,
      ...configFiles,
      join(process.cwd(), "README.md"),
      join(process.cwd(), "README.zh-TW.md"),
    ];
    const hits = targets.flatMap((file) =>
      scanText(readFileSync(file, "utf8"), config)
        .findings.filter((finding) => finding.type === "PII_ADDRESS" || finding.type === "PII_BIC")
        .map((finding) => `${file}:${finding.line ?? "?"}:${finding.type}`),
    );
    expect(hits).toEqual([]);
  });
});
