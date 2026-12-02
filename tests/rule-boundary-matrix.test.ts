/**
 * Rule-family boundary matrix (tests only).
 *
 * Not a cartesian product: each family lists only the wrappers that apply.
 * Detection is not universal; fail-closed is the guarantee. A case passes when
 * the probe never appears in protected output: it is masked and restores
 * exactly, or the operation refuses.
 *
 * Fixed-seed generation keeps the random cases reproducible. `fast-check` is
 * intentionally not used yet.
 *
 * Built-in validate hooks exercised here: email, generic-secret, url-userinfo,
 * db-connection, db-connection-ado, credit-card, iban (7 of 11). Not exercised:
 * passport-mrz, tw-business-no, public-ipv4, private-ipv4. This is a
 * family-level matrix, not complete validator coverage.
 */
import { describe, expect, it } from "vitest";
import { createPseudonymizer, type PseudonymizerService } from "../src/decision/pseudonymization.js";
import type { CustomRule, GuardConfig } from "../src/types.js";

const TOKEN_RE = new RegExp(
  "\\[" +
    "SGP" +
    "(?:1:[0-9a-f]{32}-\\d{8,12}|2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4})\\]",
  "g",
);

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const PROBE = ["Zx9Q", "m2Lp", "7Rt4", "Vb8N"].join("");

function tokensIn(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

function isCompleteToken(text: string): boolean {
  return new RegExp(TOKEN_RE.source).test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomProbe(random: () => number): string {
  const length = 16 + Math.floor(random() * 17);
  let value = "";
  for (let index = 0; index < length; index += 1) {
    value += ALPHABET[Math.floor(random() * ALPHABET.length)];
  }
  return value;
}

function padTo(value: string, length: number): string {
  return (value + "A".repeat(length)).slice(0, length);
}

function randomDigits(random: () => number, length: number): string {
  let value = "";
  for (let index = 0; index < length; index += 1) value += Math.floor(random() * 10).toString();
  return value;
}

function luhnComplete(prefix15: string): string {
  let sum = 0;
  for (let index = 0; index < 15; index += 1) {
    let digit = Number(prefix15[14 - index]);
    if (index % 2 === 0) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return prefix15 + ((10 - (sum % 10)) % 10).toString();
}

function baseConfig(customRules: CustomRule[] = [], ndaKeywords: string[] = []): GuardConfig {
  return {
    nda_keywords: ndaKeywords,
    private_domains: [],
    custom_rules: customRules,
    settings: {
      max_chars: 200000,
      show_line_numbers: true,
      preview_length: 60,
      encoding_detection: true,
    },
  };
}

function makeService(config: GuardConfig = baseConfig()): PseudonymizerService {
  const created = createPseudonymizer(config);
  if (!created.ok) throw new Error("pseudonymizer factory failed");
  return created;
}

function expectNoLeak(label: string, output: string, probe: string): void {
  expect(output, label).not.toContain(probe);
  for (const token of tokensIn(output)) expect(token, label).not.toContain(probe);
}

function checkText(label: string, original: string, probe: string, config: GuardConfig = baseConfig()): void {
  expect(original, label).toContain(probe);
  const created = makeService(config);
  const masked = created.protectText("s", original);
  if (!masked.ok) {
    expect(masked.reason, label).not.toBe("internal_failure");
    return;
  }
  expectNoLeak(label, masked.text, probe);
  expect(created.restoreText("s", masked.text), label).toEqual({ ok: true, text: original });
}

function checkJson(label: string, original: string, probe: string, config: GuardConfig = baseConfig()): void {
  expect(original, label).toContain(probe);
  const created = makeService(config);
  const input = { note: original };
  const masked = created.protectJsonForModel("s", input);
  if (!masked.ok) {
    expect(masked.reason, label).not.toBe("internal_failure");
    return;
  }
  expectNoLeak(label, JSON.stringify(masked.value), probe);
  expect(created.restoreJson("s", masked.value), label).toEqual({ ok: true, value: input });
}

type Wrapper = { label: string; wrap: (value: string) => string };
type ValueFactory = (random: () => number) => { probe: string; value: string };

function runTextMatrix(
  family: string,
  wrappers: Wrapper[],
  makeValue: ValueFactory,
  configFor?: (probe: string) => GuardConfig,
): void {
  it(`${family}: never exposes the probe in applicable wrappers`, () => {
    const random = mulberry32(0x5eed2026);
    for (let iteration = 0; iteration < 4; iteration += 1) {
      const { probe, value } = makeValue(random);
      for (const wrapper of wrappers) {
        checkText(`${family}/${wrapper.label}#${iteration}`, wrapper.wrap(value), probe, configFor?.(probe));
      }
    }
  });
}

function runJsonMatrix(family: string, wrappers: Wrapper[], makeValue: ValueFactory): void {
  it(`${family}: never exposes the probe in JSON`, () => {
    const random = mulberry32(0x5eed2026);
    for (let iteration = 0; iteration < 4; iteration += 1) {
      const { probe, value } = makeValue(random);
      for (const wrapper of wrappers) {
        checkJson(`${family}/${wrapper.label}#${iteration}`, wrapper.wrap(value), probe);
      }
    }
  });
}

function ado(value: string): string {
  return `Data Source=db.example.com;User Id=alice;${"Pass" + "word="}${value};`;
}

function truncatedMarker(): string {
  return ["[", "SGP", "2:", "DB_CONNECTION-aaaa-...]"].join("");
}

describe("rule-family boundary matrix", () => {
  describe("secret assignment", () => {
    const wrappers: Wrapper[] = [
      { label: "unquoted", wrap: (value) => `password=${value}` },
      { label: "quoted", wrap: (value) => `password="${value}"` },
      { label: "semicolon", wrap: (value) => `password=${value};secondpart` },
      { label: "nbsp", wrap: (value) => `password=${value}\u00a0tail` },
      { label: "vt", wrap: (value) => `password=${value}\u000btail` },
      { label: "ff", wrap: (value) => `password=${value}\u000ctail` },
      { label: "cr", wrap: (value) => `password=${value}\rtail` },
      { label: "backtick", wrap: (value) => `\`password=${value}\`` },
      { label: "quoted-glued-tail", wrap: (value) => `password="${value}"tail` },
      { label: "yaml", wrap: (value) => `db:\n  password: ${value}\n  host: example` },
      { label: "json-text", wrap: (value) => `{"note":"password=${value}"}` },
    ];
    runTextMatrix("secret assignment", wrappers, (random) => {
      const probe = randomProbe(random);
      return { probe, value: probe };
    });
    runJsonMatrix(
      "secret assignment",
      [{ label: "json", wrap: (value) => `password=${value}` }],
      (random) => {
        const probe = randomProbe(random);
        return { probe, value: probe };
      },
    );

    it("exempts an issued placeholder in the password position", () => {
      const created = makeService(
        baseConfig([{ description: "probe-only", pattern: escapeRegExp(PROBE), severity: "HIGH" }]),
      );
      const seed = created.protectText("s", PROBE);
      expect(seed.ok).toBe(true);
      if (!seed.ok) return;
      const token = tokensIn(seed.text)[0];
      const text = `password=${token}`;
      expect(created.protectText("s", text)).toEqual({ ok: true, text });
      expect(created.restoreText("s", text)).toEqual({ ok: true, text: `password=${PROBE}` });
    });
  });

  describe("URL and database credentials", () => {
    const wrappers: Wrapper[] = [
      { label: "url-userinfo", wrap: (value) => `https://alice:${value}@api.example.com/v1` },
      { label: "db-url", wrap: (value) => `postgres://alice:${value}@db.example.com:5432/app` },
      { label: "ado-multifield", wrap: (value) => ado(value) },
    ];
    runTextMatrix("URL and database credentials", wrappers, (random) => {
      const probe = randomProbe(random);
      return { probe, value: probe };
    });
    runJsonMatrix(
      "URL and database credentials",
      [
        { label: "url", wrap: (value) => `https://alice:${value}@api.example.com/v1` },
        { label: "db", wrap: (value) => `postgres://alice:${value}@db.example.com:5432/app` },
        { label: "ado", wrap: (value) => ado(value) },
      ],
      (random) => {
        const probe = randomProbe(random);
        return { probe, value: probe };
      },
    );
  });

  describe("token formats", () => {
    const wrappers: Wrapper[] = [
      { label: "bare", wrap: (value) => value },
      { label: "quoted", wrap: (value) => `"${value}"` },
      { label: "backtick", wrap: (value) => `\`${value}\`` },
      { label: "semicolon", wrap: (value) => `${value};next=1` },
    ];
    const factories: Array<{ name: string; make: (probe: string) => string }> = [
      { name: "openai", make: (probe) => `sk-${padTo(probe, 48)}` },
      { name: "github", make: (probe) => `ghp_${padTo(probe, 36)}` },
      { name: "stripe", make: (probe) => `sk_live_${probe.length >= 24 ? probe : padTo(probe, 24)}` },
      { name: "slack", make: (probe) => `xoxb-${padTo(probe, 40)}` },
      { name: "bearer", make: (probe) => `Bearer ${padTo(probe, 32)}` },
      { name: "jwt", make: (probe) => `eyJ${probe}.eyJ${probe}.${probe}` },
    ];
    for (const factory of factories) {
      runTextMatrix(`token formats/${factory.name}`, wrappers, (random) => {
        const probe = randomProbe(random);
        return { probe, value: factory.make(probe) };
      });
    }
    runJsonMatrix(
      "token formats/openai",
      [{ label: "json", wrap: (value) => value }],
      (random) => {
        const probe = randomProbe(random);
        return { probe, value: `sk-${padTo(probe, 48)}` };
      },
    );
  });

  describe("PII", () => {
    const wrappers: Wrapper[] = [
      { label: "bare", wrap: (value) => `contact ${value}` },
      { label: "quoted", wrap: (value) => `contact "${value}"` },
      { label: "semicolon", wrap: (value) => `contact=${value};next` },
      { label: "yaml", wrap: (value) => `contact: ${value}\nhost: example` },
    ];
    runTextMatrix("PII/email", wrappers, (random) => {
      const probe = `${randomProbe(random)}@example.com`;
      return { probe, value: probe };
    });
    runTextMatrix("PII/card", wrappers, (random) => {
      const probe = luhnComplete(randomDigits(random, 15));
      return { probe, value: probe };
    });
    runTextMatrix("PII/iban", wrappers, () => {
      const probe = ["DE89", "3704", "0044", "0532", "0130", "00"].join("");
      return { probe, value: probe };
    });
    runJsonMatrix(
      "PII/email",
      [{ label: "json", wrap: (value) => value }],
      (random) => {
        const probe = `${randomProbe(random)}@example.com`;
        return { probe, value: probe };
      },
    );
  });

  describe("NDA and custom rules", () => {
    runTextMatrix(
      "NDA",
      [
        { label: "bare", wrap: (value) => `project ${value} plan` },
        { label: "quoted", wrap: (value) => `note: "${value}"` },
        { label: "json-text", wrap: (value) => `{"note":"${value}"}` },
      ],
      (random) => {
        const probe = "CONFIDENTIAL-" + randomProbe(random);
        return { probe, value: probe };
      },
      (probe) => baseConfig([], [probe]),
    );
    runTextMatrix(
      "custom rule",
      [
        { label: "bare", wrap: (value) => `label=${value}` },
        { label: "quoted", wrap: (value) => `label="${value}"` },
        { label: "backtick", wrap: (value) => `\`${value}\`` },
        { label: "json-text", wrap: (value) => `{"label":"${value}"}` },
      ],
      (random) => {
        const probe = randomProbe(random);
        return { probe, value: probe };
      },
      (probe) => baseConfig([{ description: "matrix-custom", pattern: escapeRegExp(probe), severity: "HIGH" }]),
    );
  });

  describe("incident fixtures", () => {
    it("#157 ADO crossing a truncated marker and an issued placeholder", () => {
      const created = makeService(
        baseConfig([{ description: "probe-only", pattern: escapeRegExp(PROBE), severity: "HIGH" }]),
      );
      const seed = created.protectText("s", PROBE);
      expect(seed.ok).toBe(true);
      if (!seed.ok) return;
      const token = tokensIn(seed.text)[0];
      const truncated = truncatedMarker();
      expect(isCompleteToken(truncated)).toBe(false);
      const text = `Data Source=db.example.com;\n${"Pass" + "word="}${truncated} literal and may be truncated ${token}\n`;
      const masked = created.protectTextForModel("s", text);
      expect(masked.ok).toBe(true);
      if (!masked.ok) return;
      expect(masked.text).toContain(token);
      expect(masked.text).not.toContain(truncated);
      expect(masked.text).not.toContain("literal and may be truncated");
      expect(created.restoreTextForDisplay("s", masked.text)).toEqual({
        ok: true,
        text: text.split(token).join(PROBE),
      });
    });

    it("semicolon: unquoted value keeps the semicolon and masks the tail", () => {
      const created = makeService();
      const text = `password=${PROBE};secondpart`;
      const masked = created.protectText("s", text);
      expect(masked.ok).toBe(true);
      if (!masked.ok) return;
      expect(masked.text).not.toContain(PROBE);
      expect(masked.text).not.toContain("secondpart");
      expect(created.restoreText("s", masked.text)).toEqual({ ok: true, text });
    });

    it("quoted-glued-tail: the continuation after the closing quote is masked", () => {
      const created = makeService();
      const text = `password="${PROBE}"tail`;
      const masked = created.protectText("s", text);
      expect(masked.ok).toBe(true);
      if (!masked.ok) return;
      expect(masked.text).not.toContain(PROBE);
      expect(masked.text).not.toContain("tail");
      expect(created.restoreText("s", masked.text)).toEqual({ ok: true, text });
    });
  });
});
