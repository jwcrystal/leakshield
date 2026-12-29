import { describe, it, expect } from "vitest";
import { redactText, scanText } from "../src/scanner/engine.js";
import type { GuardConfig } from "../src/types.js";

// Build fixtures at runtime instead of writing a whole ID literal: LeakShield
// masks Taiwan IDs in tool output, and the letter table is the part under test.
const LETTER_VALUES: Readonly<Record<string, number>> = {
  A: 10, B: 11, C: 12, D: 13, E: 14, F: 15, G: 16, H: 17,
  I: 34, J: 18, K: 19, L: 20, M: 21, N: 22, O: 35, P: 23,
  Q: 24, R: 25, S: 26, T: 27, U: 28, V: 29, W: 32, X: 30,
  Y: 31, Z: 33,
};
const WEIGHTS = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];

function twId(letter: string, digits8 = "12345678"): string {
  const value = LETTER_VALUES[letter];
  if (value === undefined) throw new Error(`unknown letter ${letter}`);
  const sum =
    Math.floor(value / 10) * WEIGHTS[0] +
    (value % 10) * WEIGHTS[1] +
    [...digits8].reduce((total, digit, index) => total + Number(digit) * WEIGHTS[index + 2], 0);
  const check = (10 - (sum % 10)) % 10;
  return `${letter}${digits8}${check}`;
}

function twIdWithCheckDigit(letter: string, checkDigit: number): string {
  for (let n = 10_000_000; n < 10_001_000; n++) {
    const id = twId(letter, String(n));
    if (id.endsWith(String(checkDigit))) return id;
  }
  throw new Error(`no ${letter} ID with check digit ${checkDigit}`);
}

const config: GuardConfig = {
  nda_keywords: [],
  private_domains: [],
  custom_rules: [],
  settings: { max_chars: 200000, show_line_numbers: true, preview_length: 60 },
};

describe("台灣身分證檢查碼", () => {
  it.each(Object.keys(LETTER_VALUES))("字母 %s 的有效號碼會被偵測", (letter) => {
    const id = twId(letter);
    const result = scanText(`id=${id}`, config);
    expect(result.findings.some((finding) => finding.type === "PII_ID_TW")).toBe(true);
  });

  // Fixed expected check digits for the body "12345678". These come from the
  // official letter table, not from LETTER_VALUES, so a shared transcription
  // error in the generator fails here. The table changes if the body changes.
  it.each([
    ["A", 9],
    ["B", 0],
    ["C", 1],
    ["D", 2],
    ["E", 3],
    ["F", 4],
    ["G", 5],
    ["H", 6],
    ["I", 1],
    ["J", 7],
    ["K", 8],
    ["L", 8],
    ["M", 9],
    ["N", 0],
    ["O", 2],
    ["P", 1],
    ["Q", 2],
    ["R", 3],
    ["S", 4],
    ["T", 5],
    ["U", 6],
    ["V", 7],
    ["W", 9],
    ["X", 7],
    ["Y", 8],
    ["Z", 0],
  ] as const)("字母 %s 的固定檢查碼是 %s", (letter, check) => {
    expect(twId(letter).endsWith(String(check))).toBe(true);
  });

  it("已知有效向量會被偵測", () => {
    const id = ["A", "123456789"].join("");
    expect(scanText(`id=${id}`, config).findings.some((finding) => finding.type === "PII_ID_TW")).toBe(true);
  });

  it("已知無效向量不會被偵測", () => {
    const id = ["A", "123456788"].join("");
    expect(scanText(`id=${id}`, config).findings.some((finding) => finding.type === "PII_ID_TW")).toBe(false);
  });

  it("檢查碼為 0 的有效號碼會被偵測", () => {
    const id = twIdWithCheckDigit("A", 0);
    expect(id.endsWith("0")).toBe(true);
    expect(scanText(`id=${id}`, config).findings.some((finding) => finding.type === "PII_ID_TW")).toBe(true);
  });

  it("形狀相符但檢查碼錯誤的號碼不會被偵測", () => {
    const id = twId("A");
    const invalid = id.slice(0, -1) + String((Number(id[id.length - 1]) + 1) % 10);
    const result = scanText(`id=${invalid}`, config);
    expect(result.findings.some((finding) => finding.type === "PII_ID_TW")).toBe(false);
  });

  it("有效號碼在 redactText 會被遮罩", () => {
    const id = twId("A");
    const result = redactText(`id=${id}`, config);
    expect(result.redacted).toContain("[REDACTED_PII_ID_TW]");
    expect(result.redacted).not.toContain(id);
  });
});
