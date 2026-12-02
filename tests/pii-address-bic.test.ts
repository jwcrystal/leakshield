import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactText, scanText } from "../src/scanner/engine.js";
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
  ])("完整地址會命中：%s", (text) => {
    expect(types(text)).toContain("PII_ADDRESS");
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
  ])("未標示 8 碼、國碼錯誤或形狀不符不會命中：%s", (text) => {
    expect(types(text)).not.toContain("PII_BIC");
  });

  it("redactText 遮罩為 BIC placeholder", () => {
    const result = redactText("SWIFT: DEUTDEFF", config);
    expect(result.redacted).toContain("[REDACTED_PII_BIC]");
    expect(result.redacted).not.toContain("DEUTDEFF");
  });
});

describe("repo corpus", () => {
  function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return files(path);
      return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
    });
  }

  it("src／docs／config／README 沒有未解釋的 address/BIC 命中", () => {
    const targets = [
      ...files(join(process.cwd(), "src")),
      ...files(join(process.cwd(), "docs")).filter((file) => file.endsWith(".md")),
      ...files(join(process.cwd(), "config")).filter((file) => file.endsWith(".yaml")),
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
