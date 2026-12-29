import { describe, it, expect } from "vitest";
import { scanText, redactText } from "../src/scanner/engine.js";
import type { GuardConfig } from "../src/types.js";

const config: GuardConfig = {
  nda_keywords: [],
  private_domains: [],
  custom_rules: [],
  settings: { max_chars: 200000, show_line_numbers: false, preview_length: 60 },
};

const types = (text: string, cfg: GuardConfig = config) => scanText(text, cfg).findings.map((f) => f.type);

// ─── PII_CREDIT_CARD（Luhn）───────────────────────────────────────────────────

describe("PII_CREDIT_CARD（Luhn 驗證）", () => {
  it("命中 Luhn 有效的卡號（緊湊）", () => {
    expect(types("card 4111111111111111 ok")).toContain("PII_CREDIT_CARD");
  });

  it("命中 Luhn 有效的卡號（空格分隔）", () => {
    expect(types("card 4111 1111 1111 1111 ok")).toContain("PII_CREDIT_CARD");
  });

  it("Luhn 無效的相近數字不命中", () => {
    expect(types("id 4111111111111112 x")).not.toContain("PII_CREDIT_CARD");
  });

  it("12 位以下不命中", () => {
    expect(types("num 411111111111 x")).not.toContain("PII_CREDIT_CARD");
  });
});

// ─── PII_IBAN（mod-97）───────────────────────────────────────────────────────

describe("PII_IBAN（mod-97 驗證）", () => {
  it("命中有效 IBAN（緊湊）", () => {
    expect(types("iban GB82WEST12345698765432 ok")).toContain("PII_IBAN");
  });

  it("命中有效 IBAN（第二組樣本）", () => {
    expect(types("iban DE89370400440532013000 ok")).toContain("PII_IBAN");
  });

  it("命中有效 IBAN（四字一空格）", () => {
    expect(types("iban GB82 WEST 1234 5698 7654 32 ok")).toContain("PII_IBAN");
  });

  it("檢查碼錯一位不命中", () => {
    expect(types("iban GB82WEST12345698765433 x")).not.toContain("PII_IBAN");
  });
});

// ─── PII_IP（公共 IPv4）──────────────────────────────────────────────────────

describe("PII_IP（公共 IPv4）", () => {
  it("公共 IP 命中", () => {
    expect(types("dns 8.8.8.8 x")).toContain("PII_IP");
  });

  it("私有／回環／鏈路本地／CGNAT／保留段不命中", () => {
    for (const ip of ["192.168.1.1", "10.0.0.1", "127.0.0.1", "0.0.0.0", "169.254.1.1", "172.16.0.1", "100.64.0.1", "224.0.0.1"]) {
      expect(types(`host ${ip} x`)).not.toContain("PII_IP");
    }
  });

  it("octet 超過 255 不命中", () => {
    expect(types("v 999.1.1.1 x")).not.toContain("PII_IP");
  });
});

// ─── redactText 整合（validate 貫通遮罩路徑）─────────────────────────────────

describe("redactText 整合", () => {
  it("有效卡號被遮罩、Luhn 無效數字原樣保留", () => {
    const r = redactText("a 4111111111111111 b 4111111111111112 c", config);
    expect(r.redacted).toContain("[REDACTED_PII_CREDIT_CARD]");
    expect(r.redacted).not.toContain("4111111111111111");
    expect(r.redacted).toContain("4111111111111112");
  });
});

// ─── PII_PASSPORT（MRZ 第 2 列檢查碼）────────────────────────────────────────
describe("PII_PASSPORT（MRZ 第 2 列）", () => {
  const line2 = "L898902C36UTO7408122F1204159ZE184226B<<<<<10";

  it("四個檢查碼都正確時命中", () => {
    expect(types(`passport\n${line2}\nend`)).toContain("PII_PASSPORT");
  });

  it("檢查碼錯一位不命中", () => {
    expect(types("L898902C36UTO7408122F1204159ZE184226B<<<<<11")).not.toContain("PII_PASSPORT");
  });

  it("44 個大寫字元但不是 MRZ 不命中", () => {
    expect(types("A".repeat(44))).not.toContain("PII_PASSPORT");
  });

  it("不是整行時不命中（MRZ 一定從行首開始）", () => {
    expect(types(`mrz ${line2}`)).not.toContain("PII_PASSPORT");
  });

  it("CRLF 行尾仍命中", () => {
    expect(types(`x\r\n${line2}\r\ny`)).toContain("PII_PASSPORT");
  });

  it("redact 模式整行遮罩", () => {
    const r = redactText(`x\n${line2}\ny`, config);
    expect(r.redacted).toContain("[REDACTED_PII_PASSPORT]");
  });
});

// ─── PII_SSN 與 TW_BUSINESS_NO（皆為 opt-in）─────────────────────────────────
const optInConfig: GuardConfig = {
  ...config,
  settings: {
    ...config.settings,
    rule_overrides: { "ssn-us": true, "tw-business-no": true },
  },
};

describe("PII_SSN（opt-in）", () => {
  it("預設關閉", () => {
    expect(types("ssn 123-45-6789 x")).not.toContain("PII_SSN");
  });

  it("開啟後命中連字號格式", () => {
    expect(types("ssn 123-45-6789 x", optInConfig)).toContain("PII_SSN");
  });

  it("無效區段、群組或序號不命中", () => {
    for (const ssn of ["000-12-3456", "666-12-3456", "900-12-3456", "123-00-6789", "123-45-0000"]) {
      expect(types(`ssn ${ssn} x`, optInConfig)).not.toContain("PII_SSN");
    }
  });

  it("沒有連字號的九位數字不命中", () => {
    expect(types("ssn 123456789 x", optInConfig)).not.toContain("PII_SSN");
  });
});

describe("TW_BUSINESS_NO（opt-in）", () => {
  it("預設關閉", () => {
    expect(types("統編 22099131")).not.toContain("TW_BUSINESS_NO");
  });

  it("開啟後命中舊制與新制檢查碼", () => {
    for (const value of ["22099131", "04595252", "04595257"]) {
      expect(types(`統編 ${value}`, optInConfig)).toContain("TW_BUSINESS_NO");
    }
  });

  it("第 7 碼為 7 時接受 10 或 1 兩種算法", () => {
    expect(types("統編 10458574", optInConfig)).toContain("TW_BUSINESS_NO");
    expect(types("統編 10002478", optInConfig)).toContain("TW_BUSINESS_NO");
  });

  it("前導零的真實號碼可以命中（不排除 0 開頭）", () => {
    expect(types("統編 03557311", optInConfig)).toContain("TW_BUSINESS_NO");
  });

  it("緊貼英數字或底線的 8 位數字不算獨立統編（宿主 message id）", () => {
    expect(types("msg_2398b80400014IuDCAzHlDZ6lt", optInConfig)).not.toContain("TW_BUSINESS_NO");
    expect(types("TW22099131", optInConfig)).not.toContain("TW_BUSINESS_NO");
  });

  it("只有尾端緊貼英數字或底線的 8 位數字也不算獨立統編", () => {
    expect(types("22099131abc", optInConfig)).not.toContain("TW_BUSINESS_NO");
    expect(types("22099131_x", optInConfig)).not.toContain("TW_BUSINESS_NO");
  });

  it("標點或中日韓字緊鄰仍算獨立統編", () => {
    expect(types("統編:22099131", optInConfig)).toContain("TW_BUSINESS_NO");
    expect(types("統編22099131", optInConfig)).toContain("TW_BUSINESS_NO");
  });

  it("檢查碼錯誤不命中", () => {
    expect(types("統編 22099132", optInConfig)).not.toContain("TW_BUSINESS_NO");
    expect(types("統編 12345678", optInConfig)).not.toContain("TW_BUSINESS_NO");
  });

  it("全部同一數字或位數不符不命中", () => {
    for (const value of ["00000000", "55555555", "2209913", "220991310"]) {
      expect(types(`統編 ${value}`, optInConfig)).not.toContain("TW_BUSINESS_NO");
    }
  });

  // 宿主產生的 tool-call id 可能是 UUID 形狀；其中一段剛好通過統編檢查碼。
  // 結構識別碼不能遮罩，誤判會讓整個 request 被拒（#173 殘留）。
  const UUID = "53626577-c305-4f39-8604-b2d93b4094dc";

  it("UUID 分段中的 8 位數字不算統編", () => {
    for (const value of [
      UUID,
      `call-${UUID}`,
      `CALL-${UUID.toUpperCase()}`,
      `{${UUID}}`,
      `urn:uuid:${UUID}`,
      `prefix-${UUID}`,
    ]) {
      expect(types(value, optInConfig)).not.toContain("TW_BUSINESS_NO");
    }
  });

  it("UUID 之外的同一組數字仍算統編", () => {
    expect(types("統編 53626577", optInConfig)).toContain("TW_BUSINESS_NO");
    expect(types("call-53626577", optInConfig)).toContain("TW_BUSINESS_NO");
  });

  it("UUID 與獨立統編並存時只報獨立那一個", () => {
    for (const text of [`${UUID} 53626577`, `53626577 ${UUID}`]) {
      const findings = scanText(text, optInConfig).findings.filter((f) => f.type === "TW_BUSINESS_NO");
      expect(findings).toHaveLength(1);
      expect(findings[0].match_text).toBe("53626577");
    }
  });

  it("UUID 形狀不成立時，checksum 有效的 8 位數仍會命中", () => {
    expect(types("53626577-c305-4f39-8604-b2d93b4094dg", optInConfig)).toContain("TW_BUSINESS_NO");
  });

  it("redactText 保留 UUID，遮罩隔壁的獨立統編", () => {
    const { redacted } = redactText(`${UUID} 統編 53626577`, optInConfig);
    expect(redacted).toContain(UUID);
    expect(redacted).not.toContain("統編 53626577");
  });

  it("紅字時保留 UUID 內的 8 位數（沒有 finding 可遮）", () => {
    expect(redactText(UUID, optInConfig).redacted).toBe(UUID);
  });
});
