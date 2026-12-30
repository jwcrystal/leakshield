/**
 * Session-scoped reversible pseudonymization core (issue #22, offline core).
 *
 * This module is a PURE IN-MEMORY DATA SUBSTITUTION engine over strings and
 * strict-JSON values. It performs exact, reversible replacement of scanner
 * findings with opaque session-scoped tokens. It does NOT provide, and must
 * not be described as providing: shell escaping, tool permission decisions,
 * model dispatch, provider/streaming/WebSocket rewriting, UI restoration, or
 * persistence. Runtime adapters are not wired in this module; integrating it
 * into OpenCode hooks remains gated on runtime evidence.
 *
 * Guarantees implemented here:
 * - Bidirectional exact-string mapping per session identity (never normalized,
 *   never shared across sessions, never persisted; no TTL, no eviction, no fs).
 * - Reserved token namespace, two versions (W1, 2026-10-07): new mints are
 *   category-labelled `[SGP2:<FINDING_TYPE>-<4 letters>×3]` with a random
 *   letter-only payload (digit-free so digit-based detector families cannot
 *   match it); the legacy `[SGP1:<epoch32hex>-<counter>]` shape stays
 *   recognized so mappings issued before the switch keep restoring. Strict
 *   protection and restoration entrypoints reject foreign, expired, or
 *   malformed markers of either version. Explicit model-text entrypoints
 *   preserve unknown markers as literal text, scan them normally, and never
 *   grant them mapping ownership.
 * - Every protect/restore operation is an atomic transaction: the live
 *   registry is mutated only after the whole operation (including rescans,
 *   token-neighbor scans, capacity checks and independent absence checks)
 *   succeeds. Failed restores never mutate anything; inputs are never mutated.
 * - Issued tokens are validated FIRST, as a unit: their spans are exempt
 *   (interior findings included, before overlap checks) on input and output,
 *   and a crossing match is split at the token boundary — the token stays
 *   whole and the fragments around it are masked. Token epochs are never
 *   decoded as user content — decoding runs only over separate non-token
 *   segments, while the URL-context view crossing a token retains
 *   that token's fragment verbatim and decodes only the surrounding pieces.
 * - Failures carry ONLY a static reason string: no originals, findings,
 *   previews, exception messages, partial output, or blocked-content notices.
 *
 * Non-goals documented up front: this is not universal detection. The engine's
 * own finding collapse can hide values; the rescan plus independent absence
 * check below is defense in depth over WHAT the scanner reports, not a claim
 * that every sensitive value is detected.
 */

import { randomBytes } from "node:crypto";
import { types } from "node:util";
import { decodeSegments, scanTextWithDecoding, type DecodedSegments, type EncodedRun } from "../scanner/encoding.js";
import { scanTextInternal, type ScanOptions } from "../scanner/engine.js";
import type { Finding, FindingType, GuardConfig, ScanResult } from "../types.js";
import { FINDING_TYPES } from "../types.js";
import { SlugIndex } from "./slug-file-names.js";
import { coveredByUnion, createValueSearch, type ValueSearch } from "./value-search.js";
import {
  PSEUDONYM_TOKEN_PREFIX,
  PSEUDONYM_TOKEN_PREFIX_V2,
  PSEUDONYM_TOKEN_PREFIXES,
  TOKEN_SHAPE_V1,
  TOKEN_SHAPE_V2,
  TOKEN_EPOCH_HEX_CHARS,
  TOKEN_PAYLOAD_SEGMENT_CHARS,
  TOKEN_PAYLOAD_SEGMENTS,
  canonicalSgp2,
  CATEGORY_LABEL_SHAPE,
  EPOCH_HEX_SHAPE,
} from "../core/placeholder-grammar.js";

// ─── Public result types ─────────────────────────────────────────────────────

/** Static failure codes. Every failure result contains only `reason`. */
export type PseudonymFailureReason =
  | "invalid_session"
  | "invalid_input"
  | "session_limit"
  | "entry_limit"
  | "session_capacity"
  | "aggregate_capacity"
  | "operation_limit"
  | "truncated_content"
  | "encoded_content"
  /** Decoding stopped after exceeding 2 x max_chars of decoded payload. */
  | "decode_budget"
  /** Zero-width characters hide a value the scanner would otherwise detect. */
  | "unicode_evasion"
  | "invalid_finding_span"
  | "token_overlap"
  | "malformed_token"
  | "unknown_token"
  | "residual_sensitive_content"
  | "unsafe_structure"
  | "key_collision"
  | "epoch_collision"
  | "token_collision"
  | "scanner_failure"
  | "internal_failure";

/** Which per-operation counter tripped, and its value at the refusal. */
export interface OperationLimitDetail {
  readonly kind: "units" | "nodes" | "depth";
  readonly value: number;
}

export interface PseudonymFailure {
  ok: false;
  reason: PseudonymFailureReason;
  /** Present only with operation_limit; counts carry no content. */
  limit?: OperationLimitDetail;
}

export type PseudonymTextResult = { ok: true; text: string } | PseudonymFailure;
export type PseudonymJsonResult = { ok: true; value: unknown } | PseudonymFailure;

/** Documented conservative budgets. All values are positive safe integers. */
export interface PseudonymLimits {
  /** Live sessions with at least one committed mapping. Default 128. */
  maxSessions: number;
  /** Mapping entries (original+token pairs) per session. Default 4096. */
  maxEntriesPerSession: number;
  /**
   * Per-session charge in UTF-16 code units: originals + tokens + the session
   * identity + ENTRY_OVERHEAD_UNITS per entry. 2 bytes/unit ⇒ 2,097,152 units
   * ≈ 4 MiB. A conservative accounting bound, not an actual-JS-RSS guarantee.
   */
  maxSessionUnits: number;
  /** Aggregate mapping entries across all sessions of THIS service instance. Default 65536. */
  maxEntriesTotal: number;
  /**
   * Aggregate UTF-16-unit charge across all sessions (16,777,216 ≈ 32 MiB at
   * 2 bytes/unit). Per service instance only — not a claim about every
   * possible instance or process RSS.
   */
  maxUnitsTotal: number;
  /** Maximum strict-JSON nesting depth per operation. Default 32. */
  maxDepth: number;
  /** Maximum visited value nodes per JSON operation. Default 10000. */
  maxNodes: number;
  /**
   * Combined input+output UTF-16-unit budget per operation (text and JSON),
   * bounding traversal and restored/output growth. Default 1 Mi units.
   */
  maxUnitsPerOperation: number;
}

/** Host-specific behaviour, off by default. */
export interface PseudonymizerOptions {
  /** Also mask detected values in file names the host derives from user text (see slug-file-names.ts). */
  slugFileNames?: boolean;
}

/** Persisted-mapping seed for `seedSession` (W2/B3). */
export interface SessionSeed {
  /** The session's original 32-hex epoch (v1-era sessions keep theirs). */
  epoch: string;
  entries: ReadonlyArray<{ token: string; original: string }>;
}

export interface PseudonymizerService {
  /** Transport scope excludes only the opt-in URL rule, retaining all other detectors. */
  isTextSafe(text: string, scope?: "transport"): boolean;
  /**
   * Session-aware safety check for structural positions (identifiers,
   * transport metadata). Marker-shaped content is never unsafe per se:
   * registered markers are exempt from interior scanning; unregistered
   * payloads scan as ordinary text. Unsafe only on a scanner finding (the
   * position cannot be masked or renamed) or a scanning failure.
   * "transport-no-card" is the transport scope without the payment-card rule.
   */
  isStructuralIdentifierSafe(sessionId: string, text: string, scope?: "transport" | "transport-no-card"): boolean;
  /**
   * Rebuilds a session from persisted mappings (W2/B3, decision
   * 2026-10-07-db-over-t2). All-or-nothing: on any failure the registry is
   * untouched. Tokens must match a reserved shape exactly (either version —
   * v1 seeds keep restoring pre-upgrade mappings); originals are exact
   * strings. Budgets mirror live staging. Seeding an existing session or a
   * duplicate epoch fails; callers clear first when they mean replace.
   */
  seedSession(sessionId: string, seed: SessionSeed): { ok: true } | PseudonymFailure;
  protectText(sessionId: string, text: string): PseudonymTextResult;
  protectTextForModel(sessionId: string, text: string): PseudonymTextResult;
  restoreText(sessionId: string, text: string): PseudonymTextResult;
  restoreTextForDisplay(sessionId: string, text: string): PseudonymTextResult;
  protectJson(sessionId: string, value: unknown): PseudonymJsonResult;
  protectJsonForModel(sessionId: string, value: unknown): PseudonymJsonResult;
  restoreJson(sessionId: string, value: unknown): PseudonymJsonResult;
  /** Drops one session's mappings and releases its budgets. Safe if absent. */
  clearSession(sessionId: string): void;
  /** Read-only: whether this session currently holds committed mappings. */
  hasSession(sessionId: string): boolean;
  /**
   * Read-only committed-mapping snapshot for persistence (W2/B4). Null when
   * the session is absent. The epoch is included so a hydrated process can
   * re-register it with identical uniqueness semantics.
   */
  exportSession(sessionId: string): SessionSeed | null;
}

export type CreatePseudonymizerResult =
  | ({ ok: true } & PseudonymizerService)
  | { ok: false; reason: "STATIC_CODE" };

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Reserved, recognizable token namespace — two versions.
 *
 * v1 (legacy, still recognized for restoration of pre-upgrade mappings):
 * `[SGP1:<32 lowercase hex epoch>-<zero-padded counter>]`, e.g.
 * `[SGP1:0f1e...-00000001]`.
 *
 * v2 (minted since W1, 2026-10-07): `[SGP2:<CATEGORY>-<seg>-<seg>-<seg>]`,
 * e.g. `[SGP2:PII_EMAIL-wxyz-abcd-efgh]`. CATEGORY is the scanner
 * FindingType label (closed enum, `[A-Z][A-Z_]*`); each segment is 4
 * lowercase letters. Design constraints (decision doc W1 / T3):
 * - letter-only payload ⇒ zero digit runs (phone/card/IBAN/TW-ID families
 *   cannot match), ≤4-char hex-like runs (hex detector needs far longer);
 * - `-` after the category (not `:`) so the generic-secret keyword shape
 *   `secret\s*[:=]\s*value` cannot self-collide with `SECRET-…` labels;
 * - payload alphabet shares no shell metacharacter, like v1.
 * Any occurrence of either prefix in any scanned or restored string is
 * validated strictly against its version's shape; unknown shapes fail the
 * operation.
 */
/*
 * The issued-token grammar (prefixes and shapes) lives in
 * `src/core/placeholder-grammar.ts`; it is re-exported here because callers of
 * the decision core have always imported the prefixes from this module.
 */
export { PSEUDONYM_TOKEN_PREFIX, PSEUDONYM_TOKEN_PREFIX_V2, PSEUDONYM_TOKEN_PREFIXES };

/** True when `text` contains any reserved token prefix (either version). */
export function containsTokenPrefix(text: string): boolean {
  return PSEUDONYM_TOKEN_PREFIXES.some((prefix) => text.includes(prefix));
}

/** R-round (F1.2): seed intake accepts only real FindingType categories — a
 * tampered store must not hydrate arbitrary-category tokens into the
 * registry. Mint paths derive the label from live findings and cannot lie. */
const KNOWN_SGP2_CATEGORIES: ReadonlySet<string> = new Set<string>(FINDING_TYPES);
const PAYLOAD_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
// 26 * 9 = 234: bytes below this threshold are uniform modulo 26.
const PAYLOAD_BYTE_CEILING = 234;

/** Conservative per-entry accounting overhead in UTF-16 units. */
const ENTRY_OVERHEAD_UNITS = 64;
/** Conservative per-JSON-node accounting overhead in UTF-16 units. */
const NODE_OVERHEAD_UNITS = 8;
const SESSION_ID_MAX_UNITS = 256;

const DEFAULT_LIMITS: PseudonymLimits = {
  maxSessions: 128,
  maxEntriesPerSession: 4096,
  maxSessionUnits: 2 * 1024 * 1024, // ≈ 4 MiB at 2 bytes per UTF-16 unit
  maxEntriesTotal: 65536,
  maxUnitsTotal: 16 * 1024 * 1024, // ≈ 32 MiB at 2 bytes per UTF-16 unit
  maxDepth: 32,
  maxNodes: 10000,
  maxUnitsPerOperation: 1024 * 1024,
};

// ─── Small helpers ───────────────────────────────────────────────────────────

function fail(reason: PseudonymFailureReason, limit?: OperationLimitDetail): PseudonymFailure {
  return limit === undefined ? { ok: false, reason } : { ok: false, reason, limit };
}

function isValidSessionId(value: unknown): value is string {
  // Exact identity: no trimming, no normalization, no shared fallback.
  return typeof value === "string" && value.length > 0 && value.length <= SESSION_ID_MAX_UNITS;
}

function isPositiveSafeInt(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isValidConfigShape(config: unknown): config is GuardConfig {
  if (typeof config !== "object" || config === null) return false;
  const settings = (config as { settings?: unknown }).settings;
  if (typeof settings !== "object" || settings === null) return false;
  return isPositiveSafeInt((settings as { max_chars?: unknown }).max_chars);
}

/**
 * Durable snapshot of the validated scanner configuration. The service must
 * never re-read caller-owned objects after the factory returns: post-
 * construction mutations (settings.max_chars = NaN, custom_rules array
 * edits, nested pattern rewrites) must not be able to weaken or enlarge
 * scanning. Plain data (settings, nested rules, keyword/domain arrays,
 * exclusions) is deep-copied. The exact-value detector is snapshotted as a
 * private facade whose scanner-facing callable (findAll — the only method
 * the scanner invokes, plus the public fingerprint) is captured AND bound
 * at factory time, so no later instance or prototype lookup can weaken
 * detection. The facade exposes no detector values and never mutates the
 * caller's detector or class. Returns null when the config cannot be
 * snapshotted without invoking unsupported behavior — the factory then
 * fails statically instead of scanning weakened.
 */
function snapshotConfig(config: GuardConfig): GuardConfig | null {
  try {
    const { exact_value_detector, ...dataOnly } = config;
    const snapshot: GuardConfig = structuredClone(dataOnly);
    if (exact_value_detector !== undefined) {
      const findAll = exact_value_detector.findAll;
      if (typeof findAll !== "function") return null;
      snapshot.exact_value_detector = {
        fingerprint: exact_value_detector.fingerprint,
        findAll: findAll.bind(exact_value_detector),
      } as unknown as NonNullable<GuardConfig["exact_value_detector"]>;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function resolveLimits(
  limits: Partial<PseudonymLimits> | undefined,
): PseudonymLimits | null {
  if (limits === undefined) return { ...DEFAULT_LIMITS };
  if (typeof limits !== "object" || limits === null) return null;
  const resolved = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof PseudonymLimits>) {
    const provided = (limits as Partial<PseudonymLimits>)[key];
    if (provided === undefined) continue;
    if (!isPositiveSafeInt(provided)) return null;
    resolved[key] = provided;
  }
  return resolved;
}

interface Span {
  start: number;
  end: number;
}

function spansOverlap(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function containedInSpan(inner: Span, outer: Span): boolean {
  return inner.start >= outer.start && inner.end <= outer.end;
}

function containedInAnySpan(inner: Span, spans: Span[]): boolean {
  return spans.some((outer) => containedInSpan(inner, outer));
}

// ─── Registry ────────────────────────────────────────────────────────────────

interface SessionMaps {
  epoch: string;
  counter: number;
  forward: Map<string, string>; // exact original -> token
  reverse: Map<string, string>; // token -> exact original
  /** Originals that are only a value's slug in a file name, not values to look for elsewhere. */
  slugParts?: Set<string>;
  entries: number;
  units: number; // includes sessionId charge for fresh sessions
}

/**
 * One atomic protect transaction. Staging copies the live maps (bounded by
 * maxEntriesPerSession), is charged against every budget BEFORE publication,
 * and is published only when the whole operation has been verified.
 */
interface Transaction {
  registry: RegistryState;
  sessionId: string;
  live: SessionMaps | undefined;
  staged: SessionMaps | undefined;
  baseline: { entries: number; units: number };
  detectedOriginals: Set<string>;
  /**
   * Category of every value detected so far in this operation, so a later
   * string can mask an undetected repeat of it with the same token (#52).
   * A JSON retry seeds it from the failed first pass to cover earlier strings.
   */
  detectedValues: Map<string, { type: FindingType; severity: Finding["severity"] }>;
  /** Searches over the two sets above; rebuilt when a set has grown. */
  valuesSearch?: ValueSearch;
  originalsSearch?: ValueSearch;
  outputStrings: string[];
  /** Present only when the host asked for `slugFileNames`. */
  slugs?: {
    index: SlugIndex;
    /** How many of `detectedValues` the index holds. */
    detected: number;
    /** Texts with a file name and what was masked there, to check again once every value is known. */
    seen: Array<{ text: string; markers: readonly Span[]; matches: string }>;
  };
  /**
   * A finding crossed an owned token in this pass. A JSON walk that meets
   * such a value after the string that detected it can leave an unmasked tail;
   * one retry seeded with `detectedValues` lets every string see it.
   */
  crossTokenDetected: boolean;
  /**
   * A rescan discovered a value that the input scan did not. An earlier JSON
   * string may hold an occurrence whose spelling its own substitutions broke,
   * so the walk retries with the value seeded, exactly like a crossing token.
   */
  remaskDetected: boolean;
  /**
   * Values first discovered by an output rescan that also occur in the source
   * text. Only those need to reach strings built earlier in a JSON walk; a
   * substitution-only value is handled inside its own string, and its text
   * contains minted tokens whose identity differs between passes.
   */
  remaskValues: Set<string>;
}

// ─── Token occurrence scanning ───────────────────────────────────────────────

/**
 * Finds registered token spans. Strict callers reject every malformed or
 * unowned marker; model-text callers may leave those occurrences literal —
 * well-shaped unregistered markers are additionally reported in `preserved`
 * so callers can mask a whole marker (one unit, never nested) when a finding
 * touches its payload.
 */
/** Earliest reserved-token prefix (either version) at/after `from`. */
function tokenPrefixFinder(
  text: string,
): (from: number) => { at: number; prefix: string } | undefined {
  // Each prefix remembers its last hit, so a prefix that is absent or far ahead
  // is not searched again for every token before it.
  const known = PSEUDONYM_TOKEN_PREFIXES.map((prefix) => ({ prefix, searchedFrom: 0, at: text.indexOf(prefix) }));
  return (from) => {
    let best: { at: number; prefix: string } | undefined;
    for (const entry of known) {
      if (from < entry.searchedFrom || (entry.at !== -1 && entry.at < from)) {
        entry.searchedFrom = from;
        entry.at = text.indexOf(entry.prefix, from);
      }
      if (entry.at !== -1 && (best === undefined || entry.at < best.at)) {
        best = { at: entry.at, prefix: entry.prefix };
      }
    }
    return best;
  };
}

/** Strictly matches the versioned token shape at `at`; undefined otherwise. */
function matchTokenShape(text: string, at: number, prefix: string): string | undefined {
  const shape = prefix === PSEUDONYM_TOKEN_PREFIX_V2 ? TOKEN_SHAPE_V2 : TOKEN_SHAPE_V1;
  shape.lastIndex = at;
  const match = shape.exec(text);
  return match === null ? undefined : match[0];
}

function scanOwnedTokenSpans(
  text: string,
  isOwned: (token: string) => boolean,
  preserveUnknown = false,
): { ok: true; spans: Span[]; preserved: Span[] } | PseudonymFailure {
  const spans: Span[] = [];
  const preserved: Span[] = [];
  const findTokenPrefix = tokenPrefixFinder(text);
  let cursor = findTokenPrefix(0);
  while (cursor !== undefined) {
    const { at, prefix } = cursor;
    const token = matchTokenShape(text, at, prefix);
    if (token === undefined) {
      if (!preserveUnknown) return fail("malformed_token");
      const next = findTokenPrefix(at + prefix.length);
      const close = text.indexOf("]", at + prefix.length);
      cursor = next !== undefined && (close === -1 || next.at < close)
        ? next
        : findTokenPrefix(close === -1 ? text.length : close + 1);
      continue;
    }
    const end = at + token.length;
    if (!isOwned(token)) {
      if (!preserveUnknown) return fail("unknown_token");
      preserved.push({ start: at, end });
      cursor = findTokenPrefix(end);
      continue;
    }
    spans.push({ start: at, end });
    cursor = findTokenPrefix(end);
  }
  return { ok: true, spans, preserved };
}

// ─── Scanner plumbing ────────────────────────────────────────────────────────

/** The model boundary never honors in-text ignore directives. */
const MODEL_BOUNDARY_SCAN: ScanOptions = { honorIgnoreDirectives: false };

/**
 * Upper bound on re-mask rounds after substitution. Each round must remove
 * every uncovered finding; a rule that keeps matching newly created output is
 * refused rather than looped. Three covers chained substitutions; more would be
 * a pathological rule, and refusing is the safe answer.
 */
const MAX_REMASK_ROUNDS = 3;

type RawScanOutcome = { ok: true; original: ScanResult; runs?: EncodedRun[] } | PseudonymFailure;

function rawScan(text: string, config: GuardConfig, tokenSpans: readonly Span[] = []): RawScanOutcome {
  try {
    return {
      ok: true,
      original: scanTextInternal(
        text,
        config,
        tokenSpans.length === 0 ? MODEL_BOUNDARY_SCAN : { ...MODEL_BOUNDARY_SCAN, tokenSpans },
      ),
    };
  } catch {
    return fail("scanner_failure");
  }
}

/**
 * Decoding hazards of ONE non-token segment, scanned strictly in isolation.
 * Any truncated scanned representation or any decoded sensitive finding
 * fails closed with a static reason.
 */
interface SegmentScanOutcome {
  failure: PseudonymFailure | null;
  /** Encoded runs of this segment, at segment-relative offsets. */
  runs: EncodedRun[];
}

/**
 * Decoding hazards of ONE non-token segment, scanned strictly in isolation.
 * Any truncated scanned representation or any decoded sensitive finding
 * fails closed with a static reason. On success the scan's located runs are
 * returned so the caller can mask them without locating them a second time.
 */
function segmentDecodingHazard(
  segment: string,
  config: GuardConfig,
  encodedMaskable: boolean,
  verifiedDirectSpans: readonly Span[] = [],
  segmentOffset = 0,
): SegmentScanOutcome {
  if (segment.length === 0) return { failure: null, runs: [] };
  try {
    // Only a direct finding that the full-string scan also reports can cover
    // a decoded finding. A segment-local match of a context-sensitive rule
    // (for example `^`) is not a mask candidate in the full text.
    const localSpans = verifiedDirectSpans.flatMap((span) => {
      const start = span.start - segmentOffset;
      const end = span.end - segmentOffset;
      return start >= 0 && end <= segment.length && start < end ? [{ start, end }] : [];
    });
    const scan = scanTextWithDecoding(segment, config, MODEL_BOUNDARY_SCAN, localSpans);
    if (scan.budget_exceeded) return { failure: fail("decode_budget"), runs: [] };
    if (scan.original.was_truncated) return { failure: fail("truncated_content"), runs: [] };
    for (const decoded of scan.decoded) {
      if (decoded.was_truncated) return { failure: fail("truncated_content"), runs: [] };
    }
    // `decoded` results only exist when a decoded representation was unsafe,
    // i.e. encoded sensitive content was detected in this segment. The input
    // scan of protectStringTx tolerates it (encodedMaskable) only when the
    // scan's attributable check says every decoded finding is covered by a
    // located run. Runs decoded from the stripped/folded source are mapped
    // back to raw spans, so masking them covers the decoded evidence.
    if (scan.decoded.length > 0) {
      if (!encodedMaskable) return { failure: fail("encoded_content"), runs: [] };
      // A decoded Unicode evasion hides a finding with no source span, so it
      // always refuses, even if another occurrence decodes to the same text.
      const hasUnreadable = scan.decoded.some((result) =>
        result.findings.some((f) =>
          typeof f.match_text !== "string" ||
          (f as { unicode_detected?: unknown }).unicode_detected !== undefined,
        ),
      );
      if (hasUnreadable || !scan.attributable) {
        return { failure: fail("encoded_content"), runs: [] };
      }
    }
    return { failure: null, runs: scan.runs };
  } catch {
    return { failure: fail("scanner_failure"), runs: [] };
  }
}

/**
 * URL-decoded context hazard across validated owned tokens — the seam
 * per-segment decoding cannot cover. The decoder and the hazard share
 * decodeSegments: it decodes every percent run and "+" of the whole text and
 * re-inserts each issued token VERBATIM (a fragment's ownership derives from
 * the full validated token in the source, never from a grammar lookalike).
 * Token grammar contains no "%" or "+", so no percent run can cross a token
 * and decoding the surrounding pieces separately equals decoding the
 * user-authored parts of the whole text.
 *
 * The reassembled representation is scanned ONCE with the raw direct scanner
 * (no recursive decoding) and truncation is enforced. Each retained fragment's
 * decoded-coordinate range is tracked; a finding wholly inside a fragment is
 * that token's own interior and is exempt BEFORE any overlap consideration.
 * Every other finding — crossing matches and suspicious-Unicode synthetics
 * included — fails encoded_content (unless the scan is encodedMaskable, see
 * scanForModelBoundary); malformed ordinary spans fail statically. No decoded
 * offset is mapped back to the source here; that mapping lives in the scanner.
 *
 * The old implementation decoded a +/-50 window around each percent run and
 * skipped windows that touched no token. The whole text is decoded instead, so
 * a crossing more than one window away is no longer missed, and a malformed
 * escape only leaves its own run literal instead of suppressing the rest.
 * Bounds: URI decoding never expands UTF-16 length, so the reassembled scan is
 * never longer than the already truncation-checked input.
 */
function urlContextHazard(
  text: string,
  config: GuardConfig,
  tokenSpans: readonly Span[],
  encodedMaskable: boolean,
  directFindings: readonly Finding[],
): PseudonymFailure | null {
  if (tokenSpans.length === 0) return null;
  // Cheap pre-filter: no escape and no "+" means decodeSegments has nothing to
  // decode, and its per-unit map is not worth building on every request.
  if (!text.includes("%") && !text.includes("+")) return null;
  let segments: DecodedSegments;
  try {
    segments = decodeSegments(text, { plusAsSpace: true, retain: tokenSpans });
  } catch {
    return fail("scanner_failure");
  }
  if (!segments.changed) return null;
  const reassembled = segments.decoded;
  const ownedRanges = segments.retained;
  let scan: ScanResult;
  try {
    // The retained-token ranges are this view's own coordinates, so they are the
    // only ownership that may be handed to the scan. A raw-text token offset
    // would point at unrelated bytes after decoding.
    scan = scanTextInternal(reassembled, config, { ...MODEL_BOUNDARY_SCAN, tokenSpans: ownedRanges });
  } catch {
    return fail("scanner_failure");
  }
  if (scan.was_truncated) return fail("truncated_content");
  for (const finding of scan.findings) {
    if ((finding as { unicode_detected?: unknown }).unicode_detected !== undefined) {
      return fail("unicode_evasion");
    }
    const start = finding.match_start;
    const end = finding.match_end;
    const matched = finding.match_text;
    if (
      typeof start !== "number" || typeof end !== "number" || typeof matched !== "string" ||
      !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || start >= end || end > reassembled.length ||
      reassembled.slice(start, end) !== matched
    ) {
      return fail("invalid_finding_span");
    }
    // Token interior in the changed representation: exempt before overlap.
    if (containedInAnySpan({ start, end }, ownedRanges)) continue;
    // Only a decoded unit can form a crossing the direct scan cannot see. A
    // finding with no hot unit is byte-identical to the source, or differs only
    // at a decoded boundary, so the direct scan reports it at the same span or
    // a containing span and splitAroundOwnedTokens masks it; an unrelated
    // distant escape must not turn it into a decoded crossing. The direct
    // finding is required because a lookaround outside the span can still be
    // enabled by a neighbouring decoded unit: without it, keep the fail-closed
    // rejection.
    let decoded = false;
    for (let index = start; index < end && !decoded; index += 1) {
      decoded = segments.map.hot[index];
    }
    if (!decoded) {
      // The direct scan must also cover findings whose span grew or shrank at a
      // decoded boundary (for example a "+" terminating a URL match). Requiring
      // the exact same span/text rejected a direct finding that still contains
      // the mapped span, which would block a maskable request. If a direct
      // finding contains this span, splitAroundOwnedTokens masks that raw range.
      const spanStart = segments.map.start[start];
      const spanEnd = segments.map.end[end - 1];
      const coveredByDirect = directFindings.some((finding) => {
        const directStart = finding.match_start;
        const directEnd = finding.match_end;
        return (
          typeof directStart === "number" &&
          typeof directEnd === "number" &&
          directStart <= spanStart &&
          directEnd >= spanEnd
        );
      });
      if (coveredByDirect) continue;
    }
    // Everything else is decoded sensitive content. A maskable (input)
    // scan tolerates only findings that touch no retained token fragment
    // (the locator masks those whole); a match overlapping a fragment
    // crosses a token and can never be masked, so it refuses here
    // regardless of encodedMaskable.
    if (encodedMaskable && !ownedRanges.some((range) => spansOverlap({ start, end }, range))) continue;
    return fail("encoded_content");
  }
  return null;
}

/**
 * The model-boundary scan seam. The RAW DIRECT scanner runs over the FULL
 * string — including validated token spans — so findings that CROSS a token
 * boundary keep their full-text offsets. The URL-context hazard re-examines
 * the whole decoded form where it crosses validated tokens, retaining
 * token fragments verbatim while decoding the surrounding pieces. Decoding
 * then runs over each separate non-token segment: an issued token's epoch
 * hex is never decoded as user-encoded content, and no encoding candidate
 * is ever formed across a token gap (token delimiters break every candidate
 * run anyway, so no genuine user-side candidate is lost by splitting). With
 * no owned tokens this is exactly the historical whole-text scan-then-decode
 * behavior. `tokenSpans` must come from scanOwnedTokenSpans (ascending,
 * disjoint) and must already be strictly validated BEFORE this scan runs.
 * Input scan and output verification rescan share this seam.
 *
 * `encodedMaskable` (default false, strict) narrowly relaxes encoded_content:
 * urlContextHazard tolerates only findings touching no retained token
 * fragment, and segmentDecodingHazard tolerates a segment only when
 * decodedFindingsAttributable says every decoded finding is covered by a
 * located run. Runs decoded from the stripped/folded source are mapped back
 * to raw spans before that check, so they are maskable too.
 * Every other reason still fails. Only the INPUT scan of protectStringTx
 * sets it; that caller masks the located runs and re-verifies the substituted
 * text with the strict default as a second line of defense.
 */
function scanForModelBoundary(
  text: string,
  config: GuardConfig,
  tokenSpans: readonly Span[],
  encodedMaskable = false,
): RawScanOutcome {
  const direct = rawScan(text, config, tokenSpans);
  if (!direct.ok) return direct;
  // Full-text truncation is checked on the whole string, independent of any
  // per-segment accounting.
  if (direct.original.was_truncated) return fail("truncated_content");
  const directSpans: Span[] = [];
  for (const finding of direct.original.findings) {
    const start = finding.match_start;
    const end = finding.match_end;
    if (typeof start === "number" && typeof end === "number") directSpans.push({ start, end });
  }
  const urlHazard = urlContextHazard(
    text,
    config,
    tokenSpans,
    encodedMaskable,
    direct.original.findings,
  );
  if (urlHazard !== null) return urlHazard;
  const runs: EncodedRun[] = [];
  const scanSegment = (from: number, to: number): PseudonymFailure | null => {
    if (to <= from) return null;
    const segment = text.slice(from, to);
    const outcome = segmentDecodingHazard(segment, config, encodedMaskable, directSpans, from);
    if (outcome.failure !== null) return outcome.failure;
    for (const run of outcome.runs) {
      runs.push({ ...run, start: from + run.start, end: from + run.end });
    }
    return null;
  };
  let cursor = 0;
  for (const span of tokenSpans) {
    const hazard = scanSegment(cursor, span.start);
    if (hazard !== null) return hazard;
    cursor = span.end;
  }
  const tailHazard = scanSegment(cursor, text.length);
  if (tailHazard !== null) return tailHazard;
  return { ...direct, runs };
}

/**
 * Validates finding spans against the exact text: integer UTF-16 offsets,
 * in-range, and slice(start,end) === match_text. Synthetic spans (the engine's
 * suspicious-Unicode whole-text finding) are rejected outright. Identical
 * spans from different rules are deduplicated. Overlap rejection is
 * deliberately NOT performed here: callers must first exempt findings
 * wholly inside strictly validated owned tokens (an issued token's interior
 * may legitimately contain overlapping custom-rule matches), and every
 * remaining overlap is then resolved by union masking (P1, 2026-10-06b).
 */
type FindingSpan = Span & {
  value: string;
  type: FindingType;
  severity: Finding["severity"];
};

function validateFindingSpans(
  text: string,
  findings: readonly Finding[],
): { ok: true; spans: FindingSpan[] } | PseudonymFailure {
  const spans: FindingSpan[] = [];
  for (const finding of findings) {
    if ((finding as { unicode_detected?: unknown }).unicode_detected !== undefined) {
      return fail("unicode_evasion");
    }
    const start = finding.match_start;
    const end = finding.match_end;
    const matched = finding.match_text;
    if (
      typeof start !== "number" || typeof end !== "number" || typeof matched !== "string" ||
      !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || start >= end || end > text.length ||
      text.slice(start, end) !== matched
    ) {
      return fail("invalid_finding_span");
    }
    spans.push({ start, end, value: matched, type: finding.type, severity: finding.severity });
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const deduped: FindingSpan[] = [];
  for (const span of spans) {
    const previous = deduped[deduped.length - 1];
    if (previous && previous.start === span.start && previous.end === span.end) {
      // Identical span from different rules: keep the higher-severity label.
      if (SEVERITY_RANK[span.severity] > SEVERITY_RANK[previous.severity]) {
        previous.type = span.type;
        previous.severity = span.severity;
      }
      continue;
    }
    deduped.push(span);
  }
  return { ok: true, spans: deduped };
}

/**
 * Extend a finding to the whole preserved (unregistered) marker it touches.
 * The marker is masked as one unit, never nested.
 */
function extendToPreservedMarkers(span: FindingSpan, markers: readonly Span[], text: string): FindingSpan {
  let bounds = span;
  for (const marker of markers) {
    if (spansOverlap(span, marker)) {
      bounds = {
        start: Math.min(bounds.start, marker.start),
        end: Math.max(bounds.end, marker.end),
        value: text.slice(Math.min(span.start, marker.start), Math.max(span.end, marker.end)),
        type: span.type,
        severity: span.severity,
      };
    }
  }
  return bounds;
}

/** Sort and union-merge findings, carrying the higher-severity category forward. */
function mergeFindingSpans(spans: readonly FindingSpan[], text: string): FindingSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: FindingSpan[] = [];
  for (const bounds of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && bounds.start < last.end) {
      const outranks = SEVERITY_RANK[bounds.severity] > SEVERITY_RANK[last.severity];
      if (bounds.end > last.end) {
        merged[merged.length - 1] = {
          start: last.start,
          end: bounds.end,
          value: text.slice(last.start, bounds.end),
          type: outranks ? bounds.type : last.type,
          severity: outranks ? bounds.severity : last.severity,
        };
      } else if (outranks) {
        merged[merged.length - 1] = {
          ...last,
          type: bounds.type,
          severity: bounds.severity,
        };
      }
      continue;
    }
    merged.push({ ...bounds });
  }
  return merged;
}

/**
 * Split a finding at owned-token boundaries. The token's interior is already
 * pseudonymized and stays whole; fragments outside it keep the finding's
 * category and severity. A token that only partially overlaps the finding is
 * also kept whole: the part of the finding inside it is not plaintext.
 */
function splitAroundOwnedTokens(span: FindingSpan, tokens: readonly Span[], text: string): FindingSpan[] {
  const fragments: FindingSpan[] = [];
  let cursor = span.start;
  for (const token of tokens) {
    if (token.end <= span.start) continue;
    if (token.start >= span.end) break;
    if (token.start > cursor) {
      const end = Math.min(token.start, span.end);
      fragments.push({
        start: cursor,
        end,
        value: text.slice(cursor, end),
        type: span.type,
        severity: span.severity,
      });
    }
    cursor = Math.max(cursor, token.end);
    if (cursor >= span.end) break;
  }
  if (cursor < span.end) {
    fragments.push({
      start: cursor,
      end: span.end,
      value: text.slice(cursor, span.end),
      type: span.type,
      severity: span.severity,
    });
  }
  return fragments;
}

/**
 * Add one occurrence to a sorted, disjoint interval set, coalescing overlaps.
 * A contained occurrence adds no coverage and is dropped without allocating;
 * an occurrence that extends or bridges intervals is merged into one span.
 */
function coalesceOccurrence(
  spans: FindingSpan[],
  start: number,
  end: number,
  type: FindingType,
  severity: Finding["severity"],
  text: string,
): void {
  // First span whose end is after start.
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  if (first < spans.length && spans[first].start <= start && spans[first].end >= end) {
    // Contained: coverage does not change, but the category still competes.
    const containing = spans[first];
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[containing.severity]) {
      containing.type = type;
      containing.severity = severity;
    }
    return;
  }

  // Last span whose start is before end (exclusive).
  lo = first;
  hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start < end) lo = mid + 1;
    else hi = mid;
  }
  const last = lo;
  if (first === last) {
    spans.splice(first, 0, { start, end, value: text.slice(start, end), type, severity });
    return;
  }

  let mergedStart = start;
  let mergedEnd = end;
  let mergedType = type;
  let mergedSeverity = severity;
  for (let i = first; i < last; i += 1) {
    const span = spans[i];
    mergedStart = Math.min(mergedStart, span.start);
    mergedEnd = Math.max(mergedEnd, span.end);
    if (SEVERITY_RANK[span.severity] > SEVERITY_RANK[mergedSeverity]) {
      mergedType = span.type;
      mergedSeverity = span.severity;
    }
  }
  spans.splice(first, last - first, {
    start: mergedStart,
    end: mergedEnd,
    value: text.slice(mergedStart, mergedEnd),
    type: mergedType,
    severity: mergedSeverity,
  });
}

/**
 * Every occurrence of every detected value that the rules did not report
 * (#52). Rules depend on context, so the same characters can be a finding in
 * one place and not another. Every occurrence is offered, including ones that
 * overlap a finding, an owned token or a preserved marker: the caller
 * union-merges them with the findings and splits the merged span around owned
 * tokens. Occurrences are coalesced into disjoint intervals as they arrive, so
 * a high-multiplicity overlap (many values over the same text) adds coverage
 * instead of allocating one span per occurrence. Skipping an overlapping
 * occurrence would let another finding's substitution break the full spelling
 * and hide an unmasked tail.
 */
function repeatOccurrences(
  text: string,
  categories: Transaction["detectedValues"],
  search: ValueSearch,
): FindingSpan[] {
  const spans: FindingSpan[] = [];
  search.visitOccurrences(text, (start, end, value) => {
    const category = categories.get(value);
    if (category === undefined) return false;
    coalesceOccurrence(spans, start, end, category.type, category.severity, text);
    // Visit every occurrence; contained ones are dropped by the coalescer.
    return false;
  });
  return spans;
}

/** Slugs of the session's and this operation's values in the file names of `text`. */
function slugOccurrences(tx: Transaction, text: string, markers: readonly Span[]): FindingSpan[] {
  if (tx.slugs === undefined || !text.includes(".md")) return [];
  const { index } = tx.slugs;
  // `detectedValues` only grows and keeps insertion order: add the new tail.
  if (tx.slugs.detected < tx.detectedValues.size) {
    let position = 0;
    for (const [value, { type }] of tx.detectedValues) {
      if (position >= tx.slugs.detected) index.add(value, type);
      position += 1;
    }
    tx.slugs.detected = position;
  }
  return index.matches(text, markers).map(({ start, end, type }): FindingSpan => ({
    start, end, value: text.slice(start, end), type, severity: "HIGH",
  }));
}

/** An index over the values the session already knows: a later request may no longer hold them. */
function sessionSlugs(live: SessionMaps | undefined): NonNullable<Transaction["slugs"]> {
  const index = new SlugIndex();
  for (const [value, token] of live?.forward ?? []) {
    if (live?.slugParts?.has(value) !== true) index.add(value, categoryOfToken(token));
  }
  return { index, detected: 0, seen: [] };
}

function slugKey(matches: readonly Span[]): string {
  return matches.map(({ start, end }) => `${start}-${end}`).join();
}

/** The category in an issued token; version 1 tokens carry none. */
function categoryOfToken(token: string): FindingType {
  const label = token.startsWith(PSEUDONYM_TOKEN_PREFIX_V2)
    ? token.slice(PSEUDONYM_TOKEN_PREFIX_V2.length, token.indexOf("-", PSEUDONYM_TOKEN_PREFIX_V2.length))
    : "";
  return FINDING_TYPES.find((type) => type === label) ?? "SECRET";
}

/**
 * The search for a set that only ever grows, reusing `current` while the set
 * has not changed: a request's later strings usually add no new value.
 */
function searchOver(
  current: ValueSearch | undefined,
  values: Iterable<string>,
  size: number,
): ValueSearch {
  return current?.sourceSize === size ? current : createValueSearch(values, size);
}

// ─── Protect pipeline (per string, inside a transaction) ─────────────────────

/**
 * Protects one string inside a transaction. `chargedUnits` is the UTF-16-unit
 * amount already charged against limits.maxUnitsPerOperation for this
 * operation INCLUDING this input string (text.length for the text entry
 * point, the walk's aggregate budget for JSON strings/keys), so the combined
 * input+output charge is enforced exactly once and before materialization.
 */
function protectStringTx(
  tx: Transaction,
  config: GuardConfig,
  limits: PseudonymLimits,
  text: string,
  chargedUnits: number,
  preserveUnknownMarkers = false,
): PseudonymTextResult {
  // Per-string scanner bound: the scanner truncates beyond max_chars, which
  // this core must never accept, so reject before scanning.
  if (text.length > config.settings.max_chars) return fail("truncated_content");

  // Registered tokens are identified before scanning. Strict tool-facing
  // callers reject unknown/malformed markers; model-facing callers keep them
  // literal and scan their contents as ordinary text without exempting them.
  const owned = scanOwnedTokenSpans(
    text,
    (token) => tx.live?.reverse.get(token) !== undefined || tx.staged?.reverse.get(token) !== undefined,
    preserveUnknownMarkers,
  );
  if (!owned.ok) return owned;

  // Raw direct scan over the FULL string (cross-boundary findings keep
  // full-text offsets); decoding runs only over each separate non-token
  // segment, so issued-token epochs are never decoded as user content,
  // while the URL-context view where it crosses tokens keeps the token
  // fragments retained verbatim (see scanForModelBoundary).
  // This INPUT scan tolerates encoded_content (#48) only where every decoded
  // finding is known to be covered by a located run (no token crossing);
  // those runs, including stripped/folded runs mapped back to raw spans, are
  // masked below. Anything else is refused here, since partial masking could
  // erase the evidence the strict output rescan relies on.
  const scanned = scanForModelBoundary(text, config, owned.spans, true);
  if (!scanned.ok) return scanned;

  const collected = validateFindingSpans(text, scanned.original.findings);
  if (!collected.ok) return collected;

  // Mask the runs the input scan already located per non-token segment;
  // scanForModelBoundary offsets them into the full text.
  const encodedSpans: FindingSpan[] = (scanned.runs ?? []).map((run): FindingSpan => ({
    start: run.start,
    end: run.end,
    value: text.slice(run.start, run.end),
    type: "ENCODED",
    severity: run.severity,
  }));

  // P1 (2026-10-06b): parse uncertainty degrades to best-effort masking.
  // (1) Findings wholly inside a validated owned token are that token's own
  //     interior: already pseudonymized, exempt (unchanged).
  // (2) A finding touching a preserved (unregistered) marker extends to the
  //     WHOLE marker span — the marker is replaced as one unit, never nested
  //     (a prefix is not proof of trust; payloads are scanned as text).
  // (3) Remaining overlaps merge to their union: containment keeps the outer
  //     span, identical spans deduplicate, transitive chains merge through
  //     sort + iteration. Every actionable finding is fully covered instead
  //     of failing the request.
  // (4) Findings and repeats are union-merged, then split at owned-token
  //     boundaries: the token stays whole and the fragments around it are
  //     masked. This replaces the former token_overlap refusal; skipping any
  //     part of a crossing span would let another substitution hide an
  //     unmasked tail.
  const candidates: FindingSpan[] = [];
  for (const span of collected.spans) {
    if (containedInAnySpan(span, owned.spans)) continue;
    candidates.push(span);
  }
  // Located encoded runs join the direct findings and take the same extend,
  // sort and union-merge path (overlap with a direct finding is resolved by
  // the existing severity rule).
  candidates.push(...encodedSpans);
  const extended = candidates.map((span) => extendToPreservedMarkers(span, owned.preserved, text));
  const actionable = mergeFindingSpans(extended, text);
  for (const span of [...actionable, ...candidates]) {
    if (!tx.detectedValues.has(span.value)) {
      tx.detectedValues.set(span.value, { type: span.type, severity: span.severity });
    }
  }
  tx.valuesSearch = searchOver(tx.valuesSearch, tx.detectedValues.keys(), tx.detectedValues.size);
  for (const finding of candidates) tx.detectedOriginals.add(finding.value);
  for (const span of actionable) tx.detectedOriginals.add(span.value);

  // Source-coordinate spans discovered by an output rescan: a finding that
  // crosses an intact token has no literal source span, but its non-token
  // fragments are verbatim source text and map back exactly.
  const extraSource: FindingSpan[] = [];

  const slugMarkers = [...owned.spans, ...owned.preserved].sort((a, b) => a.start - b.start);
  let slugMatches: FindingSpan[] = [];

  type TokenSegment = { outStart: number; outEnd: number; srcStart: number; srcEnd: number };
  type BuiltString = { output: string; segments: TokenSegment[] };

  /**
   * Rebuild the substituted string from the ORIGINAL text.
   *
   * Rebuilding from source (rather than patching the previous output) is what
   * makes repeat coverage sound: an earlier substitution can destroy the
   * spelling of a value that only the output rescan discovers, so searching the
   * already-substituted string cannot see the duplicate it must mask.
   */
  const build = (extra: readonly FindingSpan[]): { ok: true; built: BuiltString } | PseudonymFailure => {
    const valuesSearch = searchOver(tx.valuesSearch, tx.detectedValues.keys(), tx.detectedValues.size);
    tx.valuesSearch = valuesSearch;
    const repeats = repeatOccurrences(text, tx.detectedValues, valuesSearch);
    slugMatches = slugOccurrences(tx, text, slugMarkers);
    const merged = mergeFindingSpans(
      [
        ...actionable,
        ...repeats.map((repeat) => extendToPreservedMarkers(repeat, owned.preserved, text)),
        ...slugMatches,
        ...extra,
      ],
      text,
    );

    // Stage only the fragments outside owned tokens. A span wholly covered by
    // token interiors yields no fragments; the union coverage checks accept a
    // finding that lives across adjacent tokens.
    const stagedSpans: Array<Span & { token: string }> = [];
    for (const span of merged) {
      if (owned.spans.some((tokenSpan) => spansOverlap(span, tokenSpan))) tx.crossTokenDetected = true;
      for (const fragment of splitAroundOwnedTokens(span, owned.spans, text)) {
        const known = tx.staged?.forward.has(fragment.value) ?? tx.live?.forward.has(fragment.value) ?? false;
        const staged = stageToken(tx, limits, fragment.value, fragment.type);
        if (!staged.ok) return staged;
        if (tx.staged !== undefined && slugMatches.length > 0) {
          const slugOnly = !tx.detectedValues.has(fragment.value) &&
            slugMatches.some((match) => spansOverlap(match, fragment));
          if (slugOnly && !known) (tx.staged.slugParts ??= new Set()).add(fragment.value);
        }
        stagedSpans.push({ start: fragment.start, end: fragment.end, token: staged.token });
      }
    }

    // Pre-allocation operation guard: the exact prospective substituted output
    // length follows from the validated disjoint spans and the staged fixed
    // tokens. Refuse BEFORE any substituted string is built or rescanned.
    let prospectiveUnits = text.length;
    for (const staged of stagedSpans) {
      prospectiveUnits += staged.token.length - (staged.end - staged.start);
    }
    if (chargedUnits + prospectiveUnits > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: chargedUnits + prospectiveUnits });
    }

    // Assemble once from checked pieces instead of repeated large-slice
    // concatenations, recording where each token landed so a later round can
    // map an output range back to source.
    const pieces: string[] = [];
    const segments: TokenSegment[] = [];
    let cursor = 0;
    let outCursor = 0;
    for (const staged of stagedSpans) {
      if (cursor < staged.start) {
        const chunk = text.slice(cursor, staged.start);
        pieces.push(chunk);
        outCursor += chunk.length;
      }
      const outStart = outCursor;
      pieces.push(staged.token);
      outCursor += staged.token.length;
      segments.push({ outStart, outEnd: outCursor, srcStart: staged.start, srcEnd: staged.end });
      cursor = staged.end;
    }
    if (cursor < text.length) pieces.push(text.slice(cursor));
    return { ok: true, built: { output: pieces.join(""), segments } };
  };

  /** Map an output offset outside every token back to its source offset. */
  const toSourceOffset = (built: BuiltString, outOffset: number): number => {
    let delta = 0;
    for (const segment of built.segments) {
      if (segment.outEnd > outOffset) break;
      delta += (segment.outEnd - segment.outStart) - (segment.srcEnd - segment.srcStart);
    }
    return outOffset - delta;
  };

  const isOwnedToken = (token: string): boolean =>
    tx.live?.reverse.get(token) !== undefined || tx.staged?.reverse.get(token) !== undefined;

  const first = build(extraSource);
  if (!first.ok) return first;
  let built = first.built;
  let rounds = 0;

  // Rescan the substituted output (defense in depth against engine collapse).
  // A finding that is not covered by an owned token is either a substitution
  // artifact (the replacement changed the surrounding syntax) or a value the
  // input scan missed. Masking is safe for both, so the core runs a bounded
  // re-mask instead of refusing; the independent absence check still runs on
  // the final text.
  for (;;) {
    const outTokens = scanOwnedTokenSpans(built.output, isOwnedToken, preserveUnknownMarkers);
    if (!outTokens.ok) return outTokens;
    const rescan = scanForModelBoundary(built.output, config, outTokens.spans);
    if (!rescan.ok) return rescan;
    const rescanSpans = validateFindingSpans(built.output, rescan.original.findings);
    if (!rescanSpans.ok) return rescanSpans;

    const uncovered = rescanSpans.spans.filter(
      (span) => !coveredByUnion(span.start, span.end, outTokens.spans),
    );
    if (uncovered.length === 0) {
      // Independent absence check of every detected original outside validated
      // owned tokens (covers key/value strings for JSON operations too).
      tx.originalsSearch = searchOver(tx.originalsSearch, tx.detectedOriginals, tx.detectedOriginals.size);
      if (!tx.originalsSearch.everyOccurrenceCoveredByUnion(built.output, outTokens.spans)) {
        return fail("residual_sensitive_content");
      }
      if (tx.slugs !== undefined && text.includes(".md")) {
        tx.slugs.seen.push({ text, markers: slugMarkers, matches: slugKey(slugMatches) });
      }
      return { ok: true, text: built.output };
    }

    // A finding crossing a preserved (unregistered) marker keeps the strict
    // behaviour: that marker is not ours, and masking over it would grant it an
    // ownership it never had.
    if (uncovered.some((span) => outTokens.preserved.some((marker) => spansOverlap(span, marker)))) {
      return fail("residual_sensitive_content");
    }
    if (rounds >= MAX_REMASK_ROUNDS) return fail("residual_sensitive_content");
    rounds += 1;
    tx.remaskDetected = true;

    // Discovering a value means masking every occurrence the source still
    // holds, not only the one this rescan reported: a duplicate may have lost
    // its spelling to an earlier substitution.
    for (const span of uncovered) {
      if (!tx.detectedValues.has(span.value)) {
        tx.detectedValues.set(span.value, { type: span.type, severity: span.severity });
      }
      tx.detectedOriginals.add(span.value);
      // Only a value the source still holds needs the earlier strings of a
      // JSON walk to see it. A substitution-only value (one that contains a
      // freshly minted token) is fully handled inside this string, and its
      // token identity changes on the retry.
      if (text.includes(span.value)) tx.remaskValues.add(span.value);
    }
    tx.valuesSearch = searchOver(tx.valuesSearch, tx.detectedValues.keys(), tx.detectedValues.size);

    // Fragments around intact tokens have no literal source value; map their
    // output range back so the rebuild masks exactly those source bytes.
    for (const span of uncovered) {
      for (const fragment of splitAroundOwnedTokens(span, outTokens.spans, built.output)) {
        const start = toSourceOffset(built, fragment.start);
        const end = toSourceOffset(built, fragment.end);
        if (end > start) {
          extraSource.push({
            start,
            end,
            value: text.slice(start, end),
            type: fragment.type,
            severity: fragment.severity,
          });
        }
      }
    }

    const next = build(extraSource);
    if (!next.ok) return next;
    // No progress means the same output would be rescanned forever.
    if (next.built.output === built.output) return fail("residual_sensitive_content");
    built = next.built;
  }
}

/** Severity rank for category selection when overlapping findings merge. */
const SEVERITY_RANK: Record<Finding["severity"], number> = { HIGH: 3, MEDIUM: 2, LOW: 1 };

function categoryLabelOf(category: FindingType): string | undefined {
  return CATEGORY_LABEL_SHAPE.test(category) ? category : undefined;
}

/**
 * Random letter-only SGP2 payload: three 4-letter lowercase segments joined
 * by hyphens (≈56.6 bits). No digits (digit-based detector families cannot
 * match), no shell metacharacters, and ≤4-char runs defeat hex-like shapes.
 * Rejection-sampled bytes keep the alphabet uniform; the bounded draw count
 * makes exhaustion return undefined (caller fails statically).
 */
function mintSgp2Payload(): string | undefined {
  const segments: string[] = [];
  for (let segment = 0; segment < TOKEN_PAYLOAD_SEGMENTS; segment += 1) {
    let chunk = "";
    for (let draw = 0; draw < 4 && chunk.length < TOKEN_PAYLOAD_SEGMENT_CHARS; draw += 1) {
      const bytes = randomBytes(TOKEN_PAYLOAD_SEGMENT_CHARS * 2);
      for (let i = 0; i < bytes.length && chunk.length < TOKEN_PAYLOAD_SEGMENT_CHARS; i += 1) {
        const byte = bytes[i];
        if (byte >= PAYLOAD_BYTE_CEILING) continue;
        chunk += PAYLOAD_ALPHABET[byte % PAYLOAD_ALPHABET.length];
      }
    }
    if (chunk.length < TOKEN_PAYLOAD_SEGMENT_CHARS) return undefined;
    segments.push(chunk);
  }
  return segments.join("-");
}

function stageToken(
  tx: Transaction,
  limits: PseudonymLimits,
  original: string,
  category: FindingType,
): { ok: true; token: string } | PseudonymFailure {
  const existing = tx.staged?.forward.get(original) ?? tx.live?.forward.get(original);
  if (existing !== undefined) return { ok: true, token: existing }; // idempotent reuse

  if (tx.staged === undefined) {
    if (tx.live === undefined && tx.registry.sessions.size >= limits.maxSessions) {
      return fail("session_limit");
    }
    // Fresh 128-bit epoch per session creation; existing sessions keep theirs.
    const epoch = tx.live ? tx.live.epoch : randomBytes(TOKEN_EPOCH_HEX_CHARS / 2).toString("hex");
    if (tx.live === undefined && tx.registry.epochs.has(epoch)) {
      return fail("epoch_collision"); // bounded fail-closed, no retry loop
    }
    tx.staged = {
      epoch,
      counter: tx.live?.counter ?? 0,
      forward: new Map(tx.live?.forward),
      reverse: new Map(tx.live?.reverse),
      slugParts: tx.live?.slugParts && new Set(tx.live.slugParts),
      entries: tx.live?.entries ?? 0,
      units: tx.live?.units ?? 0,
    };
    tx.baseline = { entries: tx.staged.entries, units: tx.staged.units };
    if (tx.live === undefined) {
      // Session identity is charged once, when the session is first committed.
      if (tx.sessionId.length > limits.maxSessionUnits) return fail("session_capacity");
      tx.staged.units += tx.sessionId.length;
    }
  }

  const staged = tx.staged;
  const label = categoryLabelOf(category);
  const payload = label === undefined ? undefined : mintSgp2Payload();
  if (label === undefined || payload === undefined) return fail("internal_failure");
  // W1 (2026-10-07): new mints are versioned, category-labelled tokens. The
  // legacy epoch/counter namespace remains recognized for restoration of
  // mappings issued before the switch.
  const token = canonicalSgp2(label, payload.replaceAll("-", ""));
  if (staged.reverse.has(token) || tx.live?.reverse.has(token)) return fail("token_collision");

  const entryUnits = original.length + token.length + ENTRY_OVERHEAD_UNITS;
  if (staged.entries + 1 > limits.maxEntriesPerSession) return fail("entry_limit");
  if (staged.units + entryUnits > limits.maxSessionUnits) return fail("session_capacity");
  const totalEntriesAfter = tx.registry.totalEntries + (staged.entries - tx.baseline.entries) + 1;
  if (totalEntriesAfter > limits.maxEntriesTotal) return fail("aggregate_capacity");
  const totalUnitsAfter =
    tx.registry.totalUnits + (staged.units - tx.baseline.units) + entryUnits;
  if (totalUnitsAfter > limits.maxUnitsTotal) return fail("aggregate_capacity");

  staged.forward.set(original, token);
  staged.reverse.set(token, original);
  staged.entries += 1;
  staged.units += entryUnits;
  return { ok: true, token };
}

function commitTransaction(tx: Transaction): void {
  const staged = tx.staged;
  // A cut part that was now detected on its own is a value like any other, also
  // when its token already existed and nothing new was staged.
  const slugParts = (staged ?? tx.live)?.slugParts;
  for (const part of slugParts ?? []) {
    if (tx.detectedValues.has(part)) slugParts?.delete(part);
  }
  if (staged === undefined) return; // safe plaintext never consumes a session
  tx.registry.sessions.set(tx.sessionId, staged);
  tx.registry.epochs.add(staged.epoch);
  tx.registry.totalEntries += staged.entries - tx.baseline.entries;
  tx.registry.totalUnits += staged.units - tx.baseline.units;
}

// ─── Restore pipeline (no registry mutation, all-or-nothing) ─────────────────

/**
 * Replaces registered tokens with their exact original. Strict tool callers
 * reject unknown markers; display callers retain them as literals. `chargedUnits`
 * is the UTF-16-unit amount already charged against limits.maxUnitsPerOperation for
 * this operation INCLUDING the input string itself (text.length for the text
 * entry point, the walk's aggregate budget for JSON strings/keys), so the
 * combined input+output charge is enforced exactly once. Every literal and
 * replacement length is charged BEFORE the piece is appended, and the final
 * join happens only after the whole output is known to fit: an oversized
 * expansion is refused before it is materialized. Token-bearing inputs are
 * charged by their ACTUAL prospective replacement pieces — never by the
 * unchanged input length — so a shrinking restoration (a short original
 * recovered from a long token) is not refused for output it never produces.
 */
function restoreStringTx(
  live: SessionMaps | undefined,
  limits: PseudonymLimits,
  text: string,
  chargedUnits: number,
  preserveUnknownMarkers = false,
): PseudonymTextResult {
  // Token-free path: output === input, charged combined with the input
  // exactly like the replacement path (budget 10 must refuse "abcdef").
  if (!containsTokenPrefix(text)) {
    if (chargedUnits + text.length > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: chargedUnits + text.length });
    }
    return { ok: true, text };
  }

  const pieces: string[] = [];
  let outputUnits = 0;
  const appendPiece = (piece: string): PseudonymFailure | null => {
    if (chargedUnits + outputUnits + piece.length > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: chargedUnits + outputUnits + piece.length });
    }
    outputUnits += piece.length;
    pieces.push(piece);
    return null;
  };

  let from = 0;
  const findTokenPrefix = tokenPrefixFinder(text);
  let cursor = findTokenPrefix(0);
  while (cursor !== undefined) {
    const { at, prefix } = cursor;
    const token = matchTokenShape(text, at, prefix);
    const original = token === undefined ? undefined : live?.reverse.get(token);
    if (token === undefined || original === undefined) {
      if (!preserveUnknownMarkers) return fail(token === undefined ? "malformed_token" : "unknown_token");
      const next = findTokenPrefix(at + prefix.length);
      const close = text.indexOf("]", at + prefix.length);
      const end = token !== undefined
        ? at + token.length
        : next !== undefined && (close === -1 || next.at < close)
          ? next.at
          : close === -1
            ? text.length
            : close + 1;
      const literalFailed = appendPiece(text.slice(from, end));
      if (literalFailed !== null) return literalFailed;
      from = end;
      cursor = findTokenPrefix(from);
      continue;
    }
    const literalFailed = appendPiece(text.slice(from, at));
    if (literalFailed !== null) return literalFailed;
    const replacementFailed = appendPiece(original);
    if (replacementFailed !== null) return replacementFailed;
    from = at + token.length;
    cursor = findTokenPrefix(from);
  }
  const tailFailed = appendPiece(text.slice(from));
  if (tailFailed !== null) return tailFailed;
  return { ok: true, text: pieces.join("") };
}

// ─── Strict-JSON traversal ───────────────────────────────────────────────────

interface WalkBudget {
  nodes: number;
  units: number;
}

type StringTransform = (text: string) => PseudonymTextResult;

const INDEX_KEY = /^(0|[1-9][0-9]*)$/;

/**
 * Descriptor-based strict-JSON walk. Accepts only strings, finite numbers,
 * booleans, null, dense arrays and plain/null-prototype objects. Rejects
 * proxies (checked with types.isProxy BEFORE any reflective traversal so no
 * trap fires), accessors (without invoking them), symbol keys, cycles, sparse
 * arrays, unexpected array properties, and unsupported types. Builds fresh
 * outputs via Object.defineProperty (safe for `__proto__` keys); never mutates
 * the input. Shared non-cyclic references are cloned again.
 */
function walkStrictJson(
  value: unknown,
  depth: number,
  path: Set<object>,
  budget: WalkBudget,
  limits: PseudonymLimits,
  transform: StringTransform,
): PseudonymJsonResult {
  budget.nodes += 1;
  budget.units += NODE_OVERHEAD_UNITS;
  if (budget.nodes > limits.maxNodes || budget.units > limits.maxUnitsPerOperation) {
    return budget.nodes > limits.maxNodes
      ? fail("operation_limit", { kind: "nodes", value: budget.nodes })
      : fail("operation_limit", { kind: "units", value: budget.units });
  }
  if (depth > limits.maxDepth) {
    return fail("operation_limit", { kind: "depth", value: depth });
  }

  if (typeof value === "string") {
    budget.units += value.length;
    if (budget.units > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: budget.units });
    }
    const transformed = transform(value);
    if (!transformed.ok) return transformed;
    budget.units += transformed.text.length;
    if (budget.units > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: budget.units });
    }
    return { ok: true, value: transformed.text };
  }
  if (value === null || typeof value === "boolean") return { ok: true, value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return fail("unsafe_structure");
    return { ok: true, value };
  }
  if (typeof value !== "object") return fail("unsafe_structure"); // undefined/bigint/function/symbol
  if (types.isProxy(value)) return fail("unsafe_structure");
  if (path.has(value)) return fail("unsafe_structure"); // cycle

  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    if (typeof key === "symbol") return fail("unsafe_structure");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
      return fail("unsafe_structure");
    }
  }

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return fail("unsafe_structure");
    const length = value.length;
    if (length > limits.maxNodes) return fail("operation_limit", { kind: "nodes", value: length });
    const indexKeys = keys.filter((key) => key !== "length");
    if (indexKeys.length !== length) {
      return fail("unsafe_structure"); // sparse array and/or unexpected properties
    }
    for (const key of indexKeys as string[]) {
      // Canonical own indices only: reject "01", out-of-range, or extra props.
      if (!INDEX_KEY.test(key) || Number(key) >= length) return fail("unsafe_structure");
    }
    path.add(value);
    const output: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const item = walkStrictJson(value[i], depth + 1, path, budget, limits, transform);
      if (!item.ok) return item;
      output.push(item.value);
    }
    path.delete(value);
    return { ok: true, value: output };
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("unsafe_structure");

  path.add(value);
  const output: Record<string, unknown> = {};
  const seenKeys = new Set<string>();
  for (const key of keys as string[]) {
    budget.units += key.length;
    if (budget.units > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: budget.units });
    }
    const transformedKey = transform(key);
    if (!transformedKey.ok) return transformedKey;
    budget.units += transformedKey.text.length;
    if (budget.units > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: budget.units });
    }
    if (seenKeys.has(transformedKey.text)) return fail("key_collision");
    seenKeys.add(transformedKey.text);
    const item = walkStrictJson(
      (value as Record<string, unknown>)[key],
      depth + 1,
      path,
      budget,
      limits,
      transform,
    );
    if (!item.ok) return item;
    Object.defineProperty(output, transformedKey.text, {
      value: item.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  path.delete(value);
  return { ok: true, value: output };
}

// ─── Service assembly ────────────────────────────────────────────────────────

interface RegistryState {
  sessions: Map<string, SessionMaps>;
  epochs: Set<string>;
  totalEntries: number;
  totalUnits: number;
}

function buildService(config: GuardConfig, limits: PseudonymLimits, options: PseudonymizerOptions): PseudonymizerService {
  // Disable the URL detector instead of removing URL text: a URL can also
  // contain a credential, private domain, keyword or configured exact value.
  // Both scopes use the same registry, so owned-marker exemptions stay local
  // to the session that issued them.
  const transportConfig: GuardConfig = {
    ...config,
    settings: {
      ...config.settings,
      rule_overrides: { ...config.settings.rule_overrides, url: false },
    },
  };
  const transportNoCardConfig: GuardConfig = {
    ...transportConfig,
    settings: {
      ...transportConfig.settings,
      rule_overrides: { ...transportConfig.settings.rule_overrides, "credit-card": false },
    },
  };
  const registry: RegistryState = {
    sessions: new Map(),
    epochs: new Set(),
    totalEntries: 0,
    totalUnits: 0,
  };

  const newTransaction = (sessionId: string): Transaction => ({
    registry,
    sessionId,
    live: registry.sessions.get(sessionId),
    staged: undefined,
    baseline: { entries: 0, units: 0 },
    detectedOriginals: new Set(),
    detectedValues: new Map(),
    outputStrings: [],
    crossTokenDetected: false,
    remaskDetected: false,
    remaskValues: new Set<string>(),
    slugs: options.slugFileNames === true ? sessionSlugs(registry.sessions.get(sessionId)) : undefined,
  });

  const isTextSafe = (text: string, scope?: "transport"): boolean => {
    if (typeof text !== "string" || text.length > limits.maxUnitsPerOperation) return false;
    try {
      const result = scanForModelBoundary(text, scope === "transport" ? transportConfig : config, []);
      return result.ok && result.original.safe;
    } catch {
      return false;
    }
  };

  /**
   * Structural positions (identifiers, transport metadata) are never masked
   * or renamed, so marker-shaped content is judged, not rejected: registered
   * markers are exempt from interior scanning (their digits are issued, not
   * user content), unregistered well-shaped markers and malformed/bare
   * prefixes scan as ordinary text. Unsafe only on a real finding (the
   * position cannot be protected without breaking the protocol) or a
   * scanning failure — P1, 2026-10-06b.
   */
  const isStructuralIdentifierSafe = (
    sessionId: string,
    text: string,
    scope?: "transport" | "transport-no-card",
  ): boolean => {
    if (typeof text !== "string" || text.length > limits.maxUnitsPerOperation) return false;
    if (!isValidSessionId(sessionId)) return false;
    try {
      const session = registry.sessions.get(sessionId);
      const owned = scanOwnedTokenSpans(
        text,
        (token) => session?.reverse.get(token) !== undefined,
        true,
      );
      if (!owned.ok) return false;
      const scopeConfig =
        scope === undefined ? config : scope === "transport" ? transportConfig : transportNoCardConfig;
      const scanned = scanForModelBoundary(text, scopeConfig, owned.spans);
      return scanned.ok && scanned.original.safe;
    } catch {
      return false;
    }
  };

  const protectTextWithPolicy = (
    sessionId: string,
    text: string,
    preserveUnknownMarkers: boolean,
  ): PseudonymTextResult => {
    if (!isValidSessionId(sessionId)) return fail("invalid_session");
    if (typeof text !== "string") return fail("invalid_input");
    if (text.length > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: text.length });
    }
    try {
      const tx = newTransaction(sessionId);
      const result = protectStringTx(tx, config, limits, text, text.length, preserveUnknownMarkers);
      if (!result.ok) return result;
      if (text.length + result.text.length > limits.maxUnitsPerOperation) {
        return fail("operation_limit", { kind: "units", value: text.length + result.text.length });
      }
      commitTransaction(tx);
      return result;
    } catch {
      return fail("internal_failure");
    }
  };

  const protectText = (sessionId: string, text: string): PseudonymTextResult =>
    protectTextWithPolicy(sessionId, text, false);
  const protectTextForModel = (sessionId: string, text: string): PseudonymTextResult =>
    protectTextWithPolicy(sessionId, text, true);

  const restoreTextWithPolicy = (
    sessionId: string,
    text: string,
    preserveUnknownMarkers: boolean,
  ): PseudonymTextResult => {
    if (!isValidSessionId(sessionId)) return fail("invalid_session");
    if (typeof text !== "string") return fail("invalid_input");
    if (text.length > limits.maxUnitsPerOperation) {
      return fail("operation_limit", { kind: "units", value: text.length });
    }
    try {
      return restoreStringTx(
        registry.sessions.get(sessionId),
        limits,
        text,
        text.length,
        preserveUnknownMarkers,
      );
    } catch {
      return fail("internal_failure");
    }
  };

  const restoreText = (sessionId: string, text: string): PseudonymTextResult =>
    restoreTextWithPolicy(sessionId, text, false);
  const restoreTextForDisplay = (sessionId: string, text: string): PseudonymTextResult =>
    restoreTextWithPolicy(sessionId, text, true);

  const protectJsonWithPolicy = (
    sessionId: string,
    value: unknown,
    preserveUnknownMarkers: boolean,
  ): PseudonymJsonResult => {
    if (!isValidSessionId(sessionId)) return fail("invalid_session");
    try {
      // One pass masks a repeat only in strings walked after the value was
      // detected. If an earlier string still holds one, the cross-string check
      // refuses; a single retry seeded with every value the first pass found
      // covers it (#52). Nothing is committed until a pass verifies.
      let seed: Transaction["detectedValues"] | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const tx = newTransaction(sessionId);
        if (seed !== undefined) tx.detectedValues = new Map(seed);
        const budget: WalkBudget = { nodes: 0, units: 0 };
        const result = walkStrictJson(value, 0, new Set(), budget, limits, (text) => {
          const protectedString = protectStringTx(tx, config, limits, text, budget.units, preserveUnknownMarkers);
          if (protectedString.ok) tx.outputStrings.push(protectedString.text);
          return protectedString;
        });
        if (!result.ok) return result;
        // A crossing finding detected in a later string can leave an earlier
        // string's repeat split around the token and its tail visible. Retry
        // once with every value the first pass found so the repeat is seen in
        // traversal order too; the output checks still run on the retry.
        if (attempt === 0 && (tx.crossTokenDetected || tx.remaskDetected)) {
          seed = tx.detectedValues;
          continue;
        }
        // A value first discovered by a rescan in this final pass could not
        // reach strings already built, and an earlier duplicate may have lost
        // its spelling to a substitution. Refuse instead of accepting a partial
        // tail; there is no further retry to spend.
        for (const value of tx.remaskValues) {
          if (seed?.has(value) !== true) return fail("residual_sensitive_content");
        }
        // A file name walked before the string that revealed its value. The
        // source is compared, not the output: a placeholder put into the name
        // changes what the rest of it looks like.
        let residual = tx.slugs?.seen.some(
          ({ text, markers, matches }) => slugKey(slugOccurrences(tx, text, markers)) !== matches,
        ) ?? false;
        for (const outputString of tx.outputStrings) {
          const tokenSpans = scanOwnedTokenSpans(
            outputString,
            (token) => tx.live?.reverse.get(token) !== undefined || tx.staged?.reverse.get(token) !== undefined,
            preserveUnknownMarkers,
          );
          if (!tokenSpans.ok) return tokenSpans;
          tx.originalsSearch = searchOver(tx.originalsSearch, tx.detectedOriginals, tx.detectedOriginals.size);
          if (!tx.originalsSearch.everyOccurrenceCoveredByUnion(outputString, tokenSpans.spans)) {
            residual = true;
            break;
          }
        }
        if (residual) {
          seed = tx.detectedValues;
          continue;
        }
        commitTransaction(tx);
        return result;
      }
      return fail("residual_sensitive_content");
    } catch {
      return fail("internal_failure");
    }
  };

  const protectJson = (sessionId: string, value: unknown): PseudonymJsonResult =>
    protectJsonWithPolicy(sessionId, value, false);
  const protectJsonForModel = (sessionId: string, value: unknown): PseudonymJsonResult =>
    protectJsonWithPolicy(sessionId, value, true);

  const restoreJson = (sessionId: string, value: unknown): PseudonymJsonResult => {
    if (!isValidSessionId(sessionId)) return fail("invalid_session");
    try {
      const budget: WalkBudget = { nodes: 0, units: 0 };
      return walkStrictJson(value, 0, new Set(), budget, limits, (text) =>
        restoreStringTx(registry.sessions.get(sessionId), limits, text, budget.units));
    } catch {
      return fail("internal_failure");
    }
  };

  const seedSession = (
    sessionId: string,
    seed: SessionSeed,
  ): { ok: true } | PseudonymFailure => {
    if (!isValidSessionId(sessionId)) return fail("invalid_session");
    try {
      if (registry.sessions.has(sessionId)) return fail("invalid_session");
      if (typeof seed.epoch !== "string" || !EPOCH_HEX_SHAPE.test(seed.epoch)) {
        return fail("invalid_input");
      }
      if (!Array.isArray(seed.entries) || seed.entries.length === 0) return fail("invalid_input");
      // R-round (F1.3): cheap caps FIRST — a hostile or hand-edited seed must
      // be sized before any map allocation (memory-exhaustion guard), and the
      // per-entry unit guard below bounds the loop itself.
      if (registry.sessions.size >= limits.maxSessions) return fail("session_limit");
      if (seed.entries.length > limits.maxEntriesPerSession) return fail("entry_limit");
      // R2-14: two phases. Phase 1 validates shape/category and accumulates
      // the unit budget WITHOUT any map allocation or key hashing — a hostile
      // or hand-edited seed is fully sized before the first Map.set, so an
      // oversized original cannot make the loop hash megabytes before its
      // rejection. Only then does phase 2 build the forward/reverse maps.
      let units = sessionId.length;
      for (const entry of seed.entries) {
        const token = entry?.token;
        const original = entry?.original;
        if (typeof token !== "string" || typeof original !== "string" || original.length === 0) {
          return fail("invalid_input");
        }
        // Exact reserved-shape match, either version (matchTokenShape binds
        // to the version implied by the token's own prefix).
        const prefix = PSEUDONYM_TOKEN_PREFIXES.find((candidate) => token.startsWith(candidate));
        if (prefix === undefined) return fail("malformed_token");
        if (matchTokenShape(token, 0, prefix) !== token) return fail("malformed_token");
        if (prefix === PSEUDONYM_TOKEN_PREFIX_V2) {
          const category = token.slice(
            PSEUDONYM_TOKEN_PREFIX_V2.length,
            token.indexOf("-", PSEUDONYM_TOKEN_PREFIX_V2.length),
          );
          if (!KNOWN_SGP2_CATEGORIES.has(category)) return fail("malformed_token");
        }
        units += original.length + token.length + ENTRY_OVERHEAD_UNITS;
        if (units > limits.maxSessionUnits) return fail("session_capacity");
      }
      const forward = new Map<string, string>();
      const reverse = new Map<string, string>();
      for (const entry of seed.entries) {
        const { token, original } = entry as { token: string; original: string };
        if (reverse.has(token)) return fail("token_collision");
        if (forward.has(original)) return fail("key_collision");
        forward.set(original, token);
        reverse.set(token, original);
      }
      if (registry.epochs.has(seed.epoch)) return fail("epoch_collision");
      if (registry.sessions.size >= limits.maxSessions) return fail("session_limit");
      if (seed.entries.length > limits.maxEntriesPerSession) return fail("entry_limit");
      if (units > limits.maxSessionUnits) return fail("session_capacity");
      if (registry.totalEntries + seed.entries.length > limits.maxEntriesTotal) {
        return fail("aggregate_capacity");
      }
      if (registry.totalUnits + units > limits.maxUnitsTotal) return fail("aggregate_capacity");
      registry.sessions.set(sessionId, {
        epoch: seed.epoch,
        counter: 0,
        forward,
        reverse,
        entries: seed.entries.length,
        units,
      });
      registry.epochs.add(seed.epoch);
      registry.totalEntries += seed.entries.length;
      registry.totalUnits += units;
      return { ok: true };
    } catch {
      return fail("internal_failure");
    }
  };

  const hasSession = (sessionId: string): boolean =>
    isValidSessionId(sessionId) && registry.sessions.has(sessionId);

  const exportSession = (sessionId: string): SessionSeed | null => {
    if (!isValidSessionId(sessionId)) return null;
    const session = registry.sessions.get(sessionId);
    if (session === undefined) return null;
    const entries = Array.from(session.forward, ([original, token]) => ({ token, original }));
    return { epoch: session.epoch, entries };
  };

  const clearSession = (sessionId: string): void => {
    if (!isValidSessionId(sessionId)) return; // idempotent, never throws
    const session = registry.sessions.get(sessionId);
    if (session === undefined) return;
    registry.sessions.delete(sessionId);
    registry.epochs.delete(session.epoch);
    registry.totalEntries -= session.entries;
    registry.totalUnits -= session.units;
  };

  return {
    isTextSafe,
    isStructuralIdentifierSafe,
    seedSession,
    protectText,
    protectTextForModel,
    restoreText,
    restoreTextForDisplay,
    protectJson,
    protectJsonForModel,
    restoreJson,
    clearSession,
    hasSession,
    exportSession,
  };
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Creates a synchronous, in-memory pseudonymizer service. The factory itself
 * only fails on statically invalid arguments (malformed config or limits) with
 * the single static reason "STATIC_CODE"; per-operation failures use their own
 * static reasons. The result spreads the service methods, so no `this` binding
 * is required.
 */
export function createPseudonymizer(
  config: GuardConfig,
  limits?: Partial<PseudonymLimits>,
  options: PseudonymizerOptions = {},
): CreatePseudonymizerResult {
  if (!isValidConfigShape(config)) return { ok: false, reason: "STATIC_CODE" };
  // Snapshot the caller config so the trusted-caller boundary stays durable
  // after construction; re-validate so a snapshot that could not carry the
  // validated fields fails statically instead of dropping protection.
  const snapshot = snapshotConfig(config);
  if (snapshot === null || !isValidConfigShape(snapshot)) {
    return { ok: false, reason: "STATIC_CODE" };
  }
  const resolved = resolveLimits(limits);
  if (resolved === null) return { ok: false, reason: "STATIC_CODE" };
  try {
    return { ok: true as const, ...buildService(snapshot, resolved, { ...options }) };
  } catch {
    return { ok: false, reason: "STATIC_CODE" };
  }
}
