/**
 * The issued-placeholder grammar, in one place.
 *
 * Everything that recognises, validates, splits or reformats a LeakShield
 * placeholder reads the shape from here. A second copy of these regexes is a
 * security bug waiting to happen: the copies drift, and a drifted copy either
 * stops recognising a real token (fail-closed refusal) or starts accepting a
 * lookalike (an exemption that should not exist).
 *
 * This module has no imports, so both the scanner and the decision core can use
 * it without a cycle.
 */

/** Version 1: `[SGP1:<32 hex epoch>-<8..12 digit counter>]`. */
export const PSEUDONYM_TOKEN_PREFIX = "[SGP1:";

/** Version 2: `[SGP2:<CATEGORY>-<4>-<4>-<4>]`. */
export const PSEUDONYM_TOKEN_PREFIX_V2 = "[SGP2:";

/** Every version's prefix. V1 is first for compatibility with older callers. */
export const PSEUDONYM_TOKEN_PREFIXES: readonly string[] = [
  PSEUDONYM_TOKEN_PREFIX,
  PSEUDONYM_TOKEN_PREFIX_V2,
];

const V1_BODY = String.raw`\[SGP1:[0-9a-f]{32}-\d{8,12}\]`;
const V2_BODY = String.raw`\[SGP2:[A-Z][A-Z_]{0,31}-[a-z]{4}-[a-z]{4}-[a-z]{4}\]`;

/** Sticky shapes, for matching one token at a known position. */
export const TOKEN_SHAPE_V1 = new RegExp(V1_BODY, "y");
export const TOKEN_SHAPE_V2 = new RegExp(V2_BODY, "y");

/** Any full placeholder anywhere in a longer string. */
export const ISSUED_PLACEHOLDER = new RegExp(`${V1_BODY}|${V2_BODY}`);

/** A string that is exactly one placeholder, with nothing around it. */
export const ISSUED_PLACEHOLDER_WHOLE = new RegExp(`^(?:${V1_BODY}|${V2_BODY})$`);

/** A fresh global scanner. Callers get their own regex so `lastIndex` state
 * cannot leak between modules. */
export function issuedPlaceholderScan(): RegExp {
  return new RegExp(`${V1_BODY}|${V2_BODY}`, "g");
}

/** Global scan for full placeholders (split, enumerate, strip). */
export const ISSUED_PLACEHOLDER_GLOBAL = issuedPlaceholderScan();

/** Sticky, for "does a placeholder start exactly at this offset". */
const PLACEHOLDER_AT = new RegExp(`${V1_BODY}|${V2_BODY}`, "y");

/**
 * True when a full placeholder starts exactly at `index`.
 *
 * Shape only: this says "these bytes form a token", not "this token was issued
 * in this session". Callers that must not trust a user-written lookalike pass
 * the session's owned token spans instead.
 */
export function issuedPlaceholderAt(text: string, index: number): boolean {
  PLACEHOLDER_AT.lastIndex = index;
  return PLACEHOLDER_AT.test(text);
}

/** True when `value` is exactly one placeholder. */
export function isIssuedPlaceholderShape(value: string): boolean {
  return ISSUED_PLACEHOLDER_WHOLE.test(value);
}
