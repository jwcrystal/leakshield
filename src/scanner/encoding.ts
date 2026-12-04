/**
 * Encoding detection and decoding utilities
 * Prevents attackers from bypassing detection using Base64, URL encoding, etc.
 */

import type { Finding, GuardConfig, ScanResult } from "../types.js";
import { ZERO_WIDTH_CHARS, scanTextInternal, type ScanOptions } from "./engine.js";
import { foldConfusables } from "./unicode.js";
import { getLineCol } from "./utils.js";
import { t } from "../i18n/index.js";

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface DecodingResult {
  decoded: string;
  encoding_type: string;
  confidence: number; // 0-1
}

/** Decoded text that hints at a credential; raises the decoder's confidence. */
const SENSITIVE_HINT = /(?:api|key|secret|token|password|sk-|ghp_|gho_)/i;

/** Fail-closed marker when the decoder stopped before covering the input. */
function decodeBudgetFinding(): Finding {
  return {
    type: "ENCODED",
    severity: "HIGH",
    line: 1,
    column: 1,
    preview: "****",
    description: t("scan.warning_decode_budget"),
  };
}

/** Shared decode work for the scan and its source-span locator. */
interface DecodeState {
  units: number;
  limit: number;
  exceeded: boolean;
  scans: Map<string, ScanResult>;
}

/**
 * Decoded payloads have their own coordinates. A token span supplied for the
 * source text points at unrelated bytes here, so ownership is never carried
 * across a decode.
 */
function withoutTokenOwnership(opts: ScanOptions | undefined): ScanOptions | undefined {
  return opts?.tokenSpans === undefined ? opts : { ...opts, tokenSpans: [] };
}

/**
 * Scan one decoded payload, counting it against the budget only on the first
 * scan. Returns null once the budget is exhausted, so callers fail closed
 * instead of continuing to decode.
 */
function scanDecoded(
  state: DecodeState,
  kind: "Base64" | "URL" | "Hex",
  decoded: string,
  config: GuardConfig,
  opts: ScanOptions | undefined,
): ScanResult | null {
  if (state.exceeded) return null;
  const key = `${kind}\0${decoded}`;
  const cached = state.scans.get(key);
  if (cached !== undefined) return cached;
  // A whole-source URL view is structurally bounded: at most one per source
  // (plus the two "+" readings), each no longer than the source it came from.
  // Charging it against the budget made a large text with a zero-width, a
  // look-alike and one percent run refuse itself. The budget stays for
  // candidate-driven decodes, which can repeat across many candidates.
  if (kind !== "URL") {
    state.units += decoded.length;
    if (state.units > state.limit) {
      state.exceeded = true;
      return null;
    }
  }
  const result = scanTextInternal(decoded, config, withoutTokenOwnership(opts));
  state.scans.set(key, result);
  return result;
}

/** A detected candidate and where it starts in the text it was detected in. */
interface EncodedCandidate {
  text: string;
  index: number;
}

// ─── Base64 Detection & Decoding ─────────────────────────────────────────────────

/**
 * Detects potential Base64 encoded strings, standard or URL-safe, padded or
 * unpadded. Each alphabet gets its own pass, like gitleaks' Std/RawURL codecs:
 * a single combined alphabet would let '-' or '_' in ordinary text join a
 * neighbouring Base64 run into one binary candidate and hide both.
 * - Length >= 16 characters, optional 0-2 '=' at the end
 * - Unpadded length not 4k+1, the one length Base64 cannot represent
 * - Reasonable character entropy
 * Decodability (including binary rejection) is decided by tryDecodeBase64.
 *
 * Nested text is itself Base64 output, so its character distribution is
 * flatter than a first-layer candidate's. Depth 2 lowers the entropy floor;
 * it stays well above a single repeated character so an "AAAA..." run is
 * still rejected.
 */
const BASE64_PATTERNS = [
  /[A-Za-z0-9+/]{16,}={0,2}/g,
  /[A-Za-z0-9_-]{16,}={0,2}/g,
];
const BASE64_ENTROPY_FLOOR = 0.3;
const NESTED_BASE64_ENTROPY_FLOOR = 0.15;
function base64EntropyFloor(config: GuardConfig): number {
  return config.settings.encoding_depth >= 2 ? NESTED_BASE64_ENTROPY_FLOOR : BASE64_ENTROPY_FLOOR;
}
function detectBase64Matches(text: string, minEntropy = BASE64_ENTROPY_FLOOR): EncodedCandidate[] {
  const candidates: EncodedCandidate[] = [];
  const seen = new Set<string>();

  for (const base64Pattern of BASE64_PATTERNS) {
    for (const match of text.matchAll(base64Pattern)) {
      const candidate = match[0];
      const unpaddedLength = candidate.length - (candidate.match(/=+$/)?.[0].length ?? 0);

      // 4k+1 cannot be Base64; 4k+2 and 4k+3 decode once padding is restored.
      if (unpaddedLength % 4 === 1) continue;

      // Check if it's likely Base64 (has reasonable entropy)
      const uniqueChars = new Set(candidate).size;
      const entropy = uniqueChars / candidate.length;

      // Low entropy suggests it's not Base64 (e.g., "AAAAAAAAAA...")
      if (entropy < minEntropy) continue;

      // The alphabets overlap on plain alphanumerics; decode each run once.
      const key = `${match.index}:${candidate}`;
      if (seen.has(key)) continue;
      seen.add(key);

      candidates.push({ text: candidate, index: match.index });
    }
  }

  return candidates;
}
/**
 * Rejects decoded binary. An encoded secret decodes to text; a UUID, git hash
 * or kebab-case identifier that happens to fit the alphabet decodes to invalid
 * UTF-8 or control bytes. Without this, adding '-' and '_' to the candidate
 * alphabet would turn ordinary identifiers into decode work.
 */
function looksLikeDecodedText(decoded: string): boolean {
  if (decoded.includes("\uFFFD")) return false;
  for (const char of decoded) {
    const code = char.codePointAt(0)!;
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}


/**
 * Attempts to decode a Base64 or base64url string and validate the result.
 * Returns null if decoding fails or the result is not text.
 */
function tryDecodeBase64(encoded: string): DecodingResult | null {
  try {
    // Both alphabets decode the same way; restore standard padding first.
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');

    const decoded = Buffer.from(padded, 'base64').toString('utf-8');

    // Validate the decoded result
    if (decoded.length < 10) return null; // Too short

    // Check if it looks like text (contains letters)
    if (!/[a-zA-Z]{2,}/.test(decoded)) return null;

    // Canonical Base64 keeps its historical decode (binary included), which
    // can carry text after a binary prefix: 4k standard values are canonical
    // without padding, so padding alone cannot select the new forms. Only the
    // forms this PR adds -- url-safe, or an unpadded 4k+2/4k+3 length -- must
    // decode to text, so an identifier that fits the alphabet stays out.
    const unpaddedLength = encoded.length - (encoded.match(/=+$/)?.[0].length ?? 0);
    const extended =
      encoded.includes("-") ||
      encoded.includes("_") ||
      (!encoded.includes("=") && unpaddedLength % 4 !== 0);
    if (extended && !looksLikeDecodedText(decoded)) return null;

    // Check for common sensitive patterns in decoded text
    const hasSensitivePattern = SENSITIVE_HINT.test(decoded);

    return {
      decoded,
      encoding_type: 'Base64',
      confidence: hasSensitivePattern ? 0.9 : 0.6,
    };
  } catch {
    return null;
  }
}

// ─── URL Encoding Detection & Decoding ───────────────────────────────────────────
/** A percent-encoded run: one or more `%XX` escapes with no text between. */
const PERCENT_RUNS = /(?:%[0-9A-Fa-f]{2})+/g;
/** Non-global probe for "this source has at least one percent run". */
const PERCENT_RUN = /%[0-9A-Fa-f]{2}/;
/**
 * Number of `%XX` escapes a UTF-8 lead byte expects. C0/C1 and F5-FF are
 * invalid leads; continuation bytes are handled as single invalid escapes so
 * they stay literal. decodeURIComponent still rejects overlongs, surrogates
 * and invalid continuations.
 */
function utf8SequenceLength(byte: number): number | null {
  if (byte <= 0x7f) return 1;
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return null;
}
/** A half-open [start, end) span of a source text. */
export interface SourceSpan {
  start: number;
  end: number;
}
/** Per decoded UTF-16 unit, the source range it came from. */
export interface DecodedUnitMap {
  /** Source start of the unit's origin. */
  start: number[];
  /** Source end (exclusive) of the unit's origin. */
  end: number[];
  /** True when decoding or "+" folding produced the unit. */
  hot: boolean[];
}
export interface DecodedSegments {
  /** The text with percent runs decoded; retained spans stay verbatim. */
  decoded: string;
  map: DecodedUnitMap;
  /** Decoded-coordinate ranges of `retain` spans, kept verbatim. */
  retained: SourceSpan[];
  /** False when no percent run decoded and no "+" folded. */
  changed: boolean;
}
export interface DecodeSegmentsOptions {
  /** Read "+" as a space (application/x-www-form-urlencoded). */
  plusAsSpace?: boolean;
  /** Source spans kept verbatim in ascending order, e.g. issued tokens. */
  retain?: readonly SourceSpan[];
}
/**
 * Decodes the URL form of `text` once, with a per-UTF-16-unit map back to the
 * source. This is the single decoder both the scan and its run locator use, so
 * a decoded value and the span it came from can never disagree.
 *
 * - Percent runs are decoded with decodeURIComponent; a run that throws
 *   URIError stays literal instead of disabling the rest of the text.
 * - `plusAsSpace` selects the two readings of "+"; a folded "+" is a hot unit
 *   because it can hide a finding from the literal scan.
 * - `retain` spans are copied verbatim (an issued token must never be decoded
 *   as user content) and reported in decoded coordinates.
 */
export function decodeSegments(text: string, opts: DecodeSegmentsOptions = {}): DecodedSegments {
  const plusAsSpace = opts.plusAsSpace === true;
  const retained = (opts.retain ?? [])
    .filter((span) =>
      Number.isInteger(span.start) &&
      Number.isInteger(span.end) &&
      span.start >= 0 &&
      span.start < span.end &&
      span.end <= text.length,
    )
    .sort((a, b) => a.start - b.start);
  const decoded: string[] = [];
  const unitStart: number[] = [];
  const unitEnd: number[] = [];
  const unitHot: boolean[] = [];
  const retainedRanges: SourceSpan[] = [];
  let changed = false;
  const appendPlain = (from: number, to: number): void => {
    for (let index = from; index < to; index += 1) {
      const plus = plusAsSpace && text[index] === "+";
      decoded.push(plus ? " " : text[index]);
      unitStart.push(index);
      unitEnd.push(index + 1);
      unitHot.push(plus);
      if (plus) changed = true;
    }
  };
  const appendDecoded = (from: number, to: number): void => {
    const appendPercentRun = (start: number, end: number): void => {
      let cursor = start;
      while (cursor < end) {
        const byte = Number.parseInt(text.slice(cursor + 1, cursor + 3), 16);
        const length = utf8SequenceLength(byte);
        const chunkEnd = length === null ? cursor + 3 : cursor + length * 3;
        // A bad byte or a truncated sequence leaves only its own escape
        // literal; a valid escape after it still decodes. Keeping the whole
        // run literal let a single "%FF" hide every other escape in the run.
        if (length === null || chunkEnd > end) {
          appendPlain(cursor, cursor + 3);
          cursor += 3;
          continue;
        }
        let run: string;
        try {
          run = decodeURIComponent(text.slice(cursor, chunkEnd));
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
          appendPlain(cursor, cursor + 3);
          cursor += 3;
          continue;
        }
        for (let index = 0; index < run.length; index += 1) {
          decoded.push(run[index]);
          unitStart.push(cursor);
          unitEnd.push(chunkEnd);
          unitHot.push(true);
        }
        changed = true;
        cursor = chunkEnd;
      }
    };
    let cursor = from;
    for (const match of text.slice(from, to).matchAll(PERCENT_RUNS)) {
      const start = from + match.index;
      const end = start + match[0].length;
      appendPlain(cursor, start);
      appendPercentRun(start, end);
      cursor = end;
    }
    appendPlain(cursor, to);
  };
  let cursor = 0;
  for (const span of retained) {
    if (span.start < cursor) continue;
    appendDecoded(cursor, span.start);
    const retainedStart = unitStart.length;
    for (let index = span.start; index < span.end; index += 1) {
      decoded.push(text[index]);
      unitStart.push(index);
      unitEnd.push(index + 1);
      unitHot.push(false);
    }
    retainedRanges.push({ start: retainedStart, end: unitStart.length });
    cursor = span.end;
  }
  appendDecoded(cursor, text.length);
  return {
    decoded: decoded.join(""),
    map: { start: unitStart, end: unitEnd, hot: unitHot },
    retained: retainedRanges,
    changed,
  };
}
/** Source extent of everything a decode produced, for diagnostics and fallbacks. */
function hotExtent(map: DecodedUnitMap): SourceSpan {
  let first = -1;
  let last = -1;
  for (let index = 0; index < map.hot.length; index += 1) {
    if (!map.hot[index]) continue;
    if (first < 0) first = index;
    last = index;
  }
  return first < 0 ? { start: 0, end: 0 } : { start: map.start[first], end: map.end[last] };
}
/** Source span of a finding whose offsets are in the decoded text. */
function spanInMap(map: DecodedUnitMap, finding: Finding): SourceSpan | null {
  const start = finding.match_start;
  const end = finding.match_end;
  if (typeof start !== "number" || typeof end !== "number") return null;
  return mapSourceSpan(map, { start, end });
}
/** Map a decoded-coordinate span back through `map`; null when it is inexact. */
function mapSourceSpan(map: DecodedUnitMap, span: SourceSpan): SourceSpan | null {
  const { start, end } = span;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= end ||
    end > map.start.length
  ) {
    return null;
  }
  return { start: map.start[start], end: map.end[end - 1] };
}

// ─── Hex Encoding Detection ──────────────────────────────────────────────────────

/**
 * Detects potential hex-encoded strings.
 */
function detectHexMatches(text: string): EncodedCandidate[] {
  const candidates: EncodedCandidate[] = [];

  // Look for sequences of hex pairs
  const hexPattern = /(?:\\x[0-9a-fA-F]{2}|[0-9a-fA-F]{32,})/g;
  const matches = text.matchAll(hexPattern);

  for (const match of matches) {
    candidates.push({ text: match[0], index: match.index });
  }

  return candidates;
}


/**
 * Attempts to decode hex-encoded text.
 */
function tryDecodeHex(encoded: string): DecodingResult | null {
  try {
    let decoded = encoded;

    // Handle \xHH format
    if (decoded.includes('\\x')) {
      decoded = decoded.replace(/\\x([0-9a-fA-F]{2})/g, (_, p1) =>
        String.fromCharCode(parseInt(p1, 16))
      );
    } else {
      // Handle raw hex format
      if (decoded.length % 2 !== 0) return null;
      decoded = Buffer.from(decoded, 'hex').toString('utf-8');
    }

    if (decoded.length < 10) return null;

    const hasSensitivePattern = SENSITIVE_HINT.test(decoded);

    return {
      decoded,
      encoding_type: 'Hex',
      confidence: hasSensitivePattern ? 0.8 : 0.5,
    };
  } catch {
    return null;
  }
}

// ─── Main Scanning with Decoding ───────────────────────────────────────────────────

export type DecodedSource = "raw" | "stripped" | "folded";

type DecodeKind = "Base64" | "URL" | "Hex";

/** How many decode layers this config allows; depth 0 is handled by scanText. */
function decodeDepth(config: GuardConfig): 1 | 2 {
  return config.settings.encoding_depth >= 2 ? 2 : 1;
}

interface NestedFinding {
  finding: Finding;
  /** Span of the inner encoded material in the text passed to the decoder. */
  span: SourceSpan | null;
}

interface NestedDecode {
  findings: NestedFinding[];
  wasTruncated: boolean;
}

/**
 * Decode ONE more layer of an already decoded payload. Each nested finding
 * carries the span of the inner encoded material, so a caller with an outer
 * offset map can re-express it in source coordinates. Nested decoding is one
 * layer by construction, so there is no recursion, and the inner scan is the
 * raw scanner: it never re-enters scanText and can never redetect encodings on
 * its own.
 */
function decodeNestedLayer(
  text: string,
  runScan: (kind: DecodeKind, decoded: string) => ScanResult | null,
  exhausted: () => boolean,
  minBase64Entropy = BASE64_ENTROPY_FLOOR,
): NestedDecode {
  const findings: NestedFinding[] = [];
  let wasTruncated = false;
  // A zero-width or folded character inside the inner run breaks candidate
  // detection exactly as it does at the first layer, so inspect the same
  // normalized views. Their spans map back to `text`; a span that cannot be
  // mapped stays null, which the caller treats as unattributable.
  const stripped = text.replace(ZERO_WIDTH_CHARS, "");
  const folded = foldConfusables(stripped);
  const sources = [...new Set([text, stripped, folded])];
  let strippedIndex: number[] | null = null;
  if (stripped !== text) {
    const zeroWidthChar = new RegExp(ZERO_WIDTH_CHARS.source);
    strippedIndex = [];
    for (let index = 0; index < text.length; index += 1) {
      if (zeroWidthChar.test(text[index])) continue;
      strippedIndex.push(index);
    }
  }
  const toTextSpan = (source: string, span: SourceSpan | null): SourceSpan | null => {
    if (span === null) return null;
    if (source === text || strippedIndex === null) return span;
    const start = strippedIndex[span.start];
    const last = strippedIndex[span.end - 1];
    if (start === undefined || last === undefined) return null;
    return { start, end: last + 1 };
  };
  const seen = new Set<string>();
  const push = (finding: Finding, span: SourceSpan | null): void => {
    const id = `${findingIdentity(finding)}\0${span?.start}:${span?.end}`;
    if (seen.has(id)) return;
    seen.add(id);
    findings.push({ finding, span });
  };

  for (const source of sources) {
    if (exhausted()) break;
    const add = (
      kind: DecodeKind,
      decoded: DecodingResult,
      minConfidence: number,
      span: SourceSpan | null,
      spanOf?: (finding: Finding) => SourceSpan | null,
    ): void => {
      if (decoded.confidence < minConfidence) return;
      const result = runScan(kind, decoded.decoded);
      if (result === null) return; // budget exhausted
      if (result.was_truncated) wasTruncated = true;
      if (result.safe) return;
      for (const finding of result.findings) {
        push(finding, toTextSpan(source, spanOf === undefined ? span : spanOf(finding)));
      }
    };
    for (const candidate of detectBase64Matches(source, minBase64Entropy)) {
      if (exhausted()) break;
      const decoded = tryDecodeBase64(candidate.text);
      if (decoded !== null) {
        add("Base64", decoded, 0.6, { start: candidate.index, end: candidate.index + candidate.text.length });
      }
    }
    const runUrl = (plusAsSpace: boolean): void => {
      const segments = decodeSegments(source, { plusAsSpace });
      if (!segments.changed) return;
      const decoded: DecodingResult = {
        decoded: segments.decoded,
        encoding_type: "URL",
        confidence: SENSITIVE_HINT.test(segments.decoded) ? 0.85 : 0.5,
      };
      // A whole-source URL decode has no candidate span: each finding's span is
      // where its decoded material came from in the source view.
      add("URL", decoded, 0.5, null, (finding) => spanInMap(segments.map, finding));
    };
    if (!exhausted() && (PERCENT_RUN.test(source) || source.includes("+"))) {
      runUrl(true);
      // "+" is ambiguous. Keep the literal reading too when both a percent run
      // and "+" are present, so a value containing "+" is not lost to the
      // form-decoding reading (the first-layer locator does the same).
      if (!exhausted() && PERCENT_RUN.test(source) && source.includes("+")) runUrl(false);
    }
    for (const candidate of detectHexMatches(source)) {
      if (exhausted()) break;
      const decoded = tryDecodeHex(candidate.text);
      if (decoded !== null) {
        add("Hex", decoded, 0.5, { start: candidate.index, end: candidate.index + candidate.text.length });
      }
    }
  }
  return { findings, wasTruncated };
}

export interface DecodedScanResult extends ScanResult {
  /** Which representation of the input this decoded result came from. */
  source: DecodedSource;
  /** Candidate start in that representation. */
  candidateIndex: number;
  /** Candidate length in that representation. */
  candidateLength: number;
  /** Encoding that produced this result. */
  kind: "Base64" | "URL" | "Hex";
  /**
   * Source span of each finding, parallel to `findings`. Whole-source URL
   * decoding has no single candidate span, so attribution needs the span of
   * the decoded material each finding came from. Null when it cannot be
   * mapped exactly.
   */
  findingSpans?: Array<SourceSpan | null>;
}

export interface ScanWithDecodingResult {
  original: ScanResult;
  decoded: DecodedScanResult[];
  was_decoded: boolean;
  encoding_types_found: string[];
  /** Runs in the raw text whose decoded form holds a finding. */
  runs: EncodedRun[];
  /** True when every decoded finding is covered by a located run. */
  attributable: boolean;
  /** True when decoding stopped after exceeding 2 x settings.max_chars. */
  budget_exceeded: boolean;
  safe: boolean;
  total_findings: number;
  findings: import("../types.js").Finding[];
}

/**
 * Scans text with automatic decoding of common encodings.
 * This prevents attackers from bypassing detection using Base64, URL encoding, etc.
 *
 * `coveredDirectSpans` are direct-finding spans that the caller has verified
 * will be masked in the full text. A decoded finding inside one of them is
 * covered by that masking. When omitted, the scan's own direct findings are
 * used, which is only safe for a whole-text scan: a segment scanned on its own
 * can match a context-sensitive rule (for example `^`) that the full-string
 * scan cannot match at that offset.
 */
export function scanTextWithDecoding(
  text: string,
  config: GuardConfig,
  opts?: ScanOptions,
  coveredDirectSpans?: readonly SourceSpan[],
): ScanWithDecodingResult {
  const results: ScanResult[] = [];
  const decodedResults: DecodedScanResult[] = [];
  const encodingTypesFound = new Set<string>();

  // 1. Scan the original text
  const originalResult = scanTextInternal(text, config, opts);
  results.push(originalResult);

  // A zero-width character inside an encoded run breaks candidate detection
  // (a ZWSP in Base64 or hex), so decode the stripped form as well. A
  // candidate whose mapped raw span is not literally that text is decoded
  // again as a hidden occurrence; a plain duplicate of the visible run is
  // skipped.
  const stripped = text.replace(ZERO_WIDTH_CHARS, "");
  // A Cyrillic/Greek look-alike swapped into an encoded run hides it the same
  // way, so decode the folded form too (#46). Folding is length-preserving on
  // the stripped text, so folded indexes map through strippedIndex unchanged.
  // Decoding never recurses.
  const folded = foldConfusables(stripped);
  const sources = [...new Set([text, stripped, folded])];
  // Map a code-unit index of `stripped` (same length as `folded`) back to the
  // raw text. Null when nothing was stripped, so folded indexes already match.
  let strippedIndex: number[] | null = null;
  if (stripped !== text) {
    const zeroWidthChar = new RegExp(ZERO_WIDTH_CHARS.source);
    strippedIndex = [];
    for (let i = 0; i < text.length; i += 1) {
      if (zeroWidthChar.test(text[i])) continue;
      strippedIndex.push(i);
    }
  }
  const mapToRaw = (index: number, length: number): { start: number; end: number } | null => {
    if (strippedIndex === null) return { start: index, end: index + length };
    const start = strippedIndex[index];
    const last = strippedIndex[index + length - 1];
    if (start === undefined || last === undefined) return null;
    return { start, end: last + 1 };
  };
  // A candidate is hidden when the normalized source found it but the raw span
  // is not literally that text: a zero-width character sat inside it, or
  // folding changed a look-alike. Decode it again instead of skipping it as a
  // duplicate of the visible run; masking only the visible run would leave
  // this copy in redacted content and safe previews.
  const isHiddenOccurrence = (source: string, candidate: EncodedCandidate): boolean => {
    if (source === text) return false;
    const span = mapToRaw(candidate.index, candidate.text.length);
    return span === null || text.slice(span.start, span.end) !== candidate.text;
  };
  const decodedCandidates = new Set<string>();
  const firstSighting = (kind: string, candidate: string): boolean => {
    const id = `${kind}\0${candidate}`;
    if (decodedCandidates.has(id)) return false;
    decodedCandidates.add(id);
    return true;
  };

  const decodeState: DecodeState = {
    units: 0,
    limit: 2 * config.settings.max_chars,
    exceeded: false,
    scans: new Map(),
  };
  const depth = decodeDepth(config);
  const base64Floor = base64EntropyFloor(config);

  for (const source of sources) {
    if (decodeState.exceeded) break;
    const sourceKind: DecodedSource =
      source === text ? "raw" : source === stripped ? "stripped" : "folded";
    // Scan each distinct decoded payload once, even when it came from several
    // candidates; still record a hidden occurrence so attribution can refuse.
    const consider = (
      kind: DecodeKind,
      decoded: DecodingResult,
      span: SourceSpan,
      minConfidence: number,
      map?: DecodedUnitMap,
    ): void => {
      if (decoded.confidence < minConfidence) return;
      let decodedResult = scanDecoded(decodeState, kind, decoded.decoded, config, opts);
      if (decodedResult === null) return;
      let nestedTruncated = false;
      let nestedFindings: Finding[] = [];
      let nestedSpans: Array<SourceSpan | null> = [];
      if (depth >= 2) {
        const nested = decodeNestedLayer(
          decoded.decoded,
          (innerKind, payload) => scanDecoded(decodeState, innerKind, payload, config, opts),
          () => decodeState.exceeded,
          base64Floor,
        );
        nestedTruncated = nested.wasTruncated;
        // Run even when the first layer already has findings: a whole-source
        // URL result only masks the spans of its own findings, so a nested
        // value elsewhere in the same decoded text would survive.
        const mapped = nested.findings.map(({ finding, span: innerSpan }) => {
          // Re-express each inner span through the outer offset map. A plain
          // Base64/Hex candidate has no map: masking the whole outer candidate
          // removes the nested value. A URL source needs the map, and a span
          // it cannot place stays null so attribution fails closed.
          const outSpan =
            map === undefined ? span : innerSpan === null ? null : mapSourceSpan(map, innerSpan);
          return { finding, span: outSpan };
        });
        const { line, col } = getLineCol(text, span.start);
        nestedFindings = mapped.map(({ finding, span: outSpan }) => ({
          ...finding,
          line,
          column: col,
          match_start: outSpan?.start,
          match_end: outSpan?.end,
        }));
        nestedSpans = mapped.map((item) => item.span);
      }
      const firstLayerFindings = decodedResult.findings;
      const findings = [...firstLayerFindings, ...nestedFindings];
      if (findings.length === 0) return;
      decodedResult = { ...decodedResult, safe: false, findings };
      const encoding_detected: NonNullable<Finding["encoding_detected"]> = kind === "Base64"
        ? { type: kind, confidence: decoded.confidence, encoded_length: span.end - span.start, decoded_length: decoded.decoded.length }
        : { type: kind, confidence: decoded.confidence };
      decodedResult.findings.forEach((f) => {
        (f as any).encoding_detected = { ...encoding_detected };
      });
      decodedResults.push({
        ...decodedResult,
        ...(nestedTruncated || decodedResult.was_truncated ? { was_truncated: true } : {}),
        source: sourceKind,
        candidateIndex: span.start,
        candidateLength: span.end - span.start,
        kind,
        ...(map === undefined
          ? {}
          : {
              findingSpans: [
                ...firstLayerFindings.map((finding) => spanInMap(map, finding)),
                ...nestedSpans,
              ],
            }),
      });
      results.push(decodedResult);
      encodingTypesFound.add(kind);
    };
    // 2. Try Base64 decoding
    for (const candidate of detectBase64Matches(source, base64Floor)) {
      if (decodeState.exceeded) break;
      const hidden = isHiddenOccurrence(source, candidate);
      if (!hidden && !firstSighting("base64", candidate.text)) continue;
      const decoded = tryDecodeBase64(candidate.text);
      if (decoded) {
        consider(
          "Base64",
          decoded,
          { start: candidate.index, end: candidate.index + candidate.text.length },
          0.6,
        );
      }
    }
    // 3. Try URL decoding
    // One whole-source decode replaces the old per-run +/-50 windows: a value
    // split between encoded and literal units is scanned as the single string
    // its reader sees, and each finding keeps an exact source span.
    if (PERCENT_RUN.test(source)) {
      const segments = decodeSegments(source, { plusAsSpace: true });
      if (segments.changed) {
        const decoded: DecodingResult = {
          decoded: segments.decoded,
          encoding_type: "URL",
          confidence: SENSITIVE_HINT.test(segments.decoded) ? 0.85 : 0.5,
        };
        consider("URL", decoded, hotExtent(segments.map), 0.5, segments.map);
      }
    }
    // 4. Try Hex decoding
    for (const candidate of detectHexMatches(source)) {
      if (decodeState.exceeded) break;
      const hidden = isHiddenOccurrence(source, candidate);
      if (!hidden && !firstSighting("hex", candidate.text)) continue;
      const decoded = tryDecodeHex(candidate.text);
      if (decoded) {
        consider(
          "Hex",
          decoded,
          { start: candidate.index, end: candidate.index + candidate.text.length },
          0.5,
        );
      }
    }
  }

  // Merge results
  const encodingTypesFoundArray = Array.from(encodingTypesFound);
  const mergedResult = mergeScanResults(results, config, encodingTypesFoundArray);
  // The locator also finds runs the generic decoder did not decode, e.g. a
  // "+" treated as a space in a URL run with no percent candidate, so it
  // must run even when decodedResults is empty. It shares the decode budget
  // and payload cache, so it cannot re-decode past the bound.
  const located = locateEncoded(text, config, opts, decodeState);
  // A finding decoded only from the stripped/folded source has its run in that
  // normalized source. Map those runs back to raw spans so they can be masked
  // like a visible run instead of refusing the whole segment.
  const hiddenSources = decodedResults.some((result) => result.source !== "raw")
    ? [...new Set([stripped, folded])].filter((source) => source !== text)
    : [];
  let evasion = located.evasion;
  const allRuns = [...located.runs];
  interface LocatedHiddenRun {
    source: DecodedSource;
    start: number;
    end: number;
    decodedMatches: string[];
  }
  const hiddenRuns: LocatedHiddenRun[] = [];
  for (const source of hiddenSources) {
    if (decodeState.exceeded) break;
    const sourceKind: DecodedSource = source === stripped ? "stripped" : "folded";
    // No second layer for a hidden source: a nested finding there would need a
    // nested hidden run, which this locator cannot map. The scan still reports
    // the nested finding (attributed to the unnormalized source), so a hidden
    // nested copy fails closed instead of disappearing.
    const hidden = locateEncoded(source, config, opts, decodeState, false);
    evasion = evasion || hidden.evasion;
    for (const run of hidden.runs) {
      const span = mapToRaw(run.start, run.end - run.start);
      if (span === null) continue;
      hiddenRuns.push({
        source: sourceKind,
        start: run.start,
        end: run.end,
        decodedMatches: run.decodedMatches,
      });
      allRuns.push({ ...run, start: span.start, end: span.end });
    }
  }
  const runsBySpan = new Map<string, EncodedRun>();
  for (const run of allRuns) {
    const key = `${run.start}:${run.end}`;
    const existing = runsBySpan.get(key);
    if (existing === undefined) {
      runsBySpan.set(key, run);
      continue;
    }
    // Same source span, different findings: keep every severity instead of
    // dropping the later run. anchorDecodedFindings adds each finding at the
    // span, so the highest severity still drives the decision.
    const findings = [...existing.findings];
    const seenFindings = new Set(findings.map((finding) => findingIdentity(finding)));
    for (const finding of run.findings) {
      const id = findingIdentity(finding);
      if (seenFindings.has(id)) continue;
      seenFindings.add(id);
      findings.push(finding);
    }
    const decodedMatches = [...new Set([...existing.decodedMatches, ...run.decodedMatches])];
    runsBySpan.set(key, {
      ...existing,
      severity: highestSeverity(findings),
      findings,
      decodedMatches,
    });
  }
  const runs = [...runsBySpan.values()];
  const budgetExceeded = decodeState.exceeded;
  if (budgetExceeded) {
    // Direct consumers of this exported scanner must see an unsafe result even
    // when the budget ran out before any sensitive payload was decoded.
    mergedResult.findings.push(decodeBudgetFinding());
    mergedResult.total_findings += 1;
    mergedResult.safe = false;
  }
  const directSpans = coveredDirectSpans ?? originalResult.findings.flatMap((finding) => {
    const start = finding.match_start;
    const end = finding.match_end;
    return typeof start === "number" && typeof end === "number" ? [{ start, end }] : [];
  });
  const decodedMatches = decodedResults.flatMap((result) =>
    result.findings.flatMap((finding, index) => {
      if (typeof finding.match_text !== "string") return [];
      // A whole-source URL decode can re-report a literal value under a
      // changed delimiter: "+" becomes a space, so a plus-containing address
      // yields a second email whose source span is inside the direct finding.
      // Masking the direct finding covers that source, so it is not an
      // unlocated encoded finding.
      const span = result.findingSpans?.[index];
      if (
        result.kind === "URL" &&
        result.source === "raw" &&
        span !== undefined &&
        span !== null &&
        directSpans.some((direct) => direct.start <= span.start && direct.end >= span.end)
      ) {
        return [];
      }
      return [finding.match_text];
    }),
  );
  const directMatches = originalResult.findings.flatMap((f) =>
    typeof f.match_text === "string" ? [f.match_text] : [],
  );
  // A hidden finding needs a hidden run only when the encoded material its
  // decoded span covers holds a hidden point. For URL that means a percent run
  // the finding covers; a normalized point only in literal text belongs to the
  // visible run variant. Without the old +/-50 windows a finding maps to its
  // own source span, so one occurrence cannot borrow another's coverage.
  const hiddenDecoded = decodedResults.filter((result) => result.source !== "raw");
  const percentMasksBySource = new Map<DecodedSource, Uint8Array>();
  const percentMaskFor = (source: DecodedSource): Uint8Array => {
    const cached = percentMasksBySource.get(source);
    if (cached !== undefined) return cached;
    const sourceText = source === "stripped" ? stripped : folded;
    const mask = new Uint8Array(sourceText.length);
    for (const match of sourceText.matchAll(PERCENT_RUNS)) {
      mask.fill(1, match.index, match.index + match[0].length);
    }
    percentMasksBySource.set(source, mask);
    return mask;
  };
  /**
   * True when [from, to) contains a point changed by normalization. For a URL
   * result only a point inside a percent run counts; a changed point only in
   * literal context belongs to the visible run variant.
   */
  const hiddenPointIn = (result: DecodedScanResult, from: number, to: number): boolean => {
    const sourceText = result.source === "stripped" ? stripped : folded;
    const percentMask = result.kind === "URL" ? percentMaskFor(result.source) : null;
    for (let index = from; index < to; index += 1) {
      const rawIndex = strippedIndex === null ? index : strippedIndex[index];
      const changed = rawIndex !== undefined && text[rawIndex] !== sourceText[index];
      const gap =
        strippedIndex !== null &&
        index + 1 < to &&
        strippedIndex[index + 1] > strippedIndex[index] + 1;
      if (!changed && !gap) continue;
      if (percentMask !== null && percentMask[index] === 0) continue;
      return true;
    }
    return false;
  };
  /** Source span of finding `index` in the representation it was decoded from. */
  const findingSpan = (result: DecodedScanResult, index: number): SourceSpan | null => {
    const spans = result.findingSpans;
    if (spans !== undefined) return spans[index] ?? null;
    // A URL result without a map cannot be attributed; failing closed beats
    // borrowing the run of another occurrence.
    if (result.kind === "URL") return null;
    return { start: result.candidateIndex, end: result.candidateIndex + result.candidateLength };
  };
  // The scan and the locator decode a source with the same decodeSegments
  // view, so a finding's span equals the span of the run it came from. Index
  // the runs by that key: the overlap search below is only a fallback for the
  // nested or merged spans the exact key cannot express. Without the index,
  // many hidden occurrences compared every finding with every run.
  const hiddenRunsBySpan = new Map<string, LocatedHiddenRun[]>();
  for (const run of hiddenRuns) {
    const key = `${run.source}\0${run.start}:${run.end}`;
    const bucket = hiddenRunsBySpan.get(key);
    if (bucket === undefined) hiddenRunsBySpan.set(key, [run]);
    else bucket.push(run);
  }
  const coveredByAnyRun = new Set<string>(directMatches);
  for (const run of runs) {
    for (const match of run.decodedMatches) coveredByAnyRun.add(match);
  }
  let hiddenAttributable = true;
  for (const result of hiddenDecoded) {
    for (let index = 0; index < result.findings.length; index += 1) {
      const finding = result.findings[index];
      const match = finding.match_text;
      const span = findingSpan(result, index);
      if (typeof match !== "string" || span === null) {
        hiddenAttributable = false;
        break;
      }
      const needsHiddenRun = hiddenPointIn(result, span.start, span.end);
      let covered = false;
      if (needsHiddenRun) {
        const exact = hiddenRunsBySpan.get(`${result.source}\0${span.start}:${span.end}`);
        covered = exact?.some((run) => run.decodedMatches.includes(match)) ?? false;
        if (!covered) {
          covered = hiddenRuns.some((run) =>
            run.source === result.source &&
            run.start < span.end &&
            run.end > span.start &&
            hiddenPointIn(result, Math.max(run.start, span.start), Math.min(run.end, span.end)) &&
            run.decodedMatches.includes(match),
          );
        }
      } else {
        covered = coveredByAnyRun.has(match);
      }
      if (!covered) {
        hiddenAttributable = false;
        break;
      }
    }
    if (!hiddenAttributable) break;
  }
  const attributable =
    !budgetExceeded &&
    hiddenAttributable &&
    (decodedResults.length === 0 ||
      decodedFindingsAttributable(text, config, opts, decodedMatches, directMatches, { runs, evasion }));

  return {
    original: originalResult,
    decoded: decodedResults,
    was_decoded: encodingTypesFound.size > 0,
    encoding_types_found: Array.from(encodingTypesFound),
    runs,
    attributable,
    budget_exceeded: budgetExceeded,
    ...mergedResult,
  };
}

/**
 * Merges multiple scan results into a single result.
 * Deduplicates findings by position and type.
 */
function mergeScanResults(
  results: ScanResult[],
  config: GuardConfig,
  encodingTypesFound: string[]
): Omit<ScanResult, 'summary' | 'recommendation'> {
  const allFindings = results.flatMap(r => r.findings);

  // Deduplicate by type and position
  const seen = new Set<string>();
  const deduplicated: typeof allFindings = [];

  for (const finding of allFindings) {
    const key = `${finding.type}:${finding.match_start}:${finding.match_end}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(finding);
    }
  }

  const safe = deduplicated.length === 0;
  const highCount = deduplicated.filter(f => f.severity === "HIGH").length;
  const medCount = deduplicated.filter(f => f.severity === "MEDIUM").length;
  const lowCount = deduplicated.length - highCount - medCount;

  const hasEncodedFindings = encodingTypesFound.length > 0;

  return {
    safe,
    total_findings: deduplicated.length,
    findings: deduplicated,
  };
}

// ─── Source-span location of encoded runs ───────────────────────────────────────

/** Half-open UTF-16 source span of an encoded run whose decoded form has a finding. */
export interface EncodedRun {
  start: number;
  end: number;
  severity: Finding["severity"];
  /** match_text of the decoded findings behind this run. */
  decodedMatches: string[];
  /** The decoded findings behind this run, tagged with `encoding_detected`. */
  findings: Finding[];
}

/**
 * True when masking the runs located in `text` accounts for EVERY decoded
 * finding in `decodedMatches` (the match_text values the whole-segment
 * decoding scan reported). Two checks:
 * - Evasion: a located decoded form that reports a Unicode evasion returns
 *   false. The same character can be percent-encoded, which the coverage
 *   check cannot see, and the finding it hides has no source span.
 * - Coverage: each decoded match must equal, or be a substring of, a decoded
 *   match of a located run or a direct match (substring because the generic
 *   decoder's +/-50 windows can clip a value the locator sees in full). Direct
 *   matches count because those windows also re-report plain findings near any
 *   percent run, and the direct findings are masked anyway.
 *
 * Normalization is deliberately not checked here: a zero-width or look-alike
 * character anywhere in the segment used to refuse the whole request even when
 * it sat far from every encoded run. scanTextWithDecoding maps the runs of the
 * stripped/folded source back to raw spans and passes them in, so a finding
 * decoded from those sources is covered like a visible run.
 */
export function decodedFindingsAttributable(
  text: string,
  config: GuardConfig,
  opts: ScanOptions | undefined,
  decodedMatches: readonly string[],
  directMatches: readonly string[],
  precomputed?: { runs: EncodedRun[]; evasion: boolean },
): boolean {
  const { runs, evasion } = precomputed ?? locateEncoded(text, config, opts);
  if (evasion) return false;
  const located = new Set<string>(directMatches);
  for (const run of runs) {
    for (const match of run.decodedMatches) located.add(match);
  }
  // Every decoded finding comes from the same decodeSegments view as the runs,
  // so its match text is either a run's match or a direct finding; the old
  // substring tolerance only existed for the clipped +/-50 windows.
  for (const wanted of new Set(decodedMatches)) {
    if (!located.has(wanted)) return false;
  }
  return true;
}

/** What makes two findings distinct: dropping one must never lose a severity. */
function findingIdentity(finding: Finding): string {
  return JSON.stringify([finding.type, finding.severity, finding.description, finding.match_text]);
}

/**
 * Re-expresses the encoded findings of a decoding scan as spans of `text`.
 * scanTextWithDecoding reports decoded findings at offsets of the DECODED
 * string, which redaction would apply to the source. Here each located run
 * contributes its decoded findings at the run's exact source span, so a
 * placeholder replaces the whole run.
 *
 * When the decoded findings cannot all be attributed to located runs (a
 * finding no located run covers, a Unicode evasion, a finding without text),
 * it fails closed:
 * every encoded finding loses its offsets, so no redacted content or safe
 * preview is built for the result. `encoding_detected` is kept either way,
 * which the redaction verifier and deidentify rely on to stay fail-closed.
 */
export function anchorDecodedFindings(
  text: string,
  scan: ScanWithDecodingResult,
  config: GuardConfig,
  opts?: ScanOptions,
): Finding[] {
  if (scan.decoded.length === 0) return scan.findings;

  const decodedFindings = scan.decoded.flatMap((r) => r.findings);
  let attributable = scan.attributable;
  for (const finding of decodedFindings) {
    if (typeof finding.match_text !== "string" || (finding as { unicode_detected?: unknown }).unicode_detected !== undefined) {
      attributable = false;
      break;
    }
  }
  if (!attributable) {
    // Read scan.decoded, not the merged findings: the merge drops a decoded
    // finding whose decoded offsets equal a direct finding's, and the direct
    // finding alone would still produce a redaction that misses the run.
    const seen = new Set<string>();
    const stripped: Finding[] = [];
    for (const finding of decodedFindings) {
      const key = findingIdentity(finding);
      if (seen.has(key)) continue;
      seen.add(key);
      const { match_start: _start, match_end: _end, ...rest } = finding;
      stripped.push(rest);
    }
    return [
      ...scan.original.findings,
      ...stripped,
      ...(scan.budget_exceeded ? [decodeBudgetFinding()] : []),
    ];
  }

  const anchored: Finding[] = [];
  const seen = new Set<string>();
  // Every finding of a run shares the run's span, so the span alone cannot
  // tell them apart: identity comes from the decoded match, taken before
  // match_text is rewritten to the source slice.
  const add = (finding: Finding, identity: string): void => {
    const key = `${finding.match_start}:${finding.match_end}:${identity}`;
    if (seen.has(key)) return;
    seen.add(key);
    anchored.push(finding);
  };
  for (const finding of scan.original.findings) add(finding, findingIdentity(finding));
  for (const run of scan.runs) {
    const { line, col } = getLineCol(text, run.start);
    for (const finding of run.findings) {
      add(
        {
          ...finding,
          line,
          column: col,
          match_start: run.start,
          match_end: run.end,
          match_text: text.slice(run.start, run.end),
        },
        findingIdentity(finding),
      );
    }
  }
  // A decoded finding can be covered by a direct finding or by a run that
  // does not retain its identity (for example a LOW run spanning a HIGH
  // decoded finding). Anchor it to the covering direct span so its severity
  // stays in the decision.
  const directSpans = scan.original.findings.flatMap((finding) => {
    const start = finding.match_start;
    const end = finding.match_end;
    return typeof start === "number" && typeof end === "number" ? [{ start, end }] : [];
  });
  for (const result of scan.decoded) {
    if (result.kind !== "URL" || result.source !== "raw") continue;
    for (let index = 0; index < result.findings.length; index += 1) {
      const finding = result.findings[index];
      const span = result.findingSpans?.[index];
      if (span === undefined || span === null) continue;
      const identity = findingIdentity(finding);
      const retainedByRun = scan.runs.some(
        (run) =>
          run.start <= span.start &&
          run.end >= span.end &&
          run.findings.some((candidate) => findingIdentity(candidate) === identity),
      );
      const alreadyDirect = scan.original.findings.some(
        (candidate) =>
          candidate.match_start === span.start &&
          candidate.match_end === span.end &&
          findingIdentity(candidate) === identity,
      );
      if (retainedByRun || alreadyDirect) continue;
      const cover = directSpans.find((direct) => direct.start <= span.start && direct.end >= span.end);
      if (cover === undefined) continue;
      const { line, col } = getLineCol(text, cover.start);
      add(
        {
          ...finding,
          line,
          column: col,
          match_start: cover.start,
          match_end: cover.end,
          match_text: text.slice(cover.start, cover.end),
        },
        identity,
      );
    }
  }
  return anchored;
}

const SEVERITY_ORDER: Record<Finding["severity"], number> = { HIGH: 3, MEDIUM: 2, LOW: 1 };

function highestSeverity(findings: readonly Finding[]): Finding["severity"] {
  let best: Finding["severity"] = "LOW";
  for (const finding of findings) {
    if (SEVERITY_ORDER[finding.severity] > SEVERITY_ORDER[best]) best = finding.severity;
  }
  return best;
}

/**
 * Locates the encoded runs of `text` whose decoded form holds a finding, as
 * exact spans of `text` itself. It works on `text` alone; callers that also
 * decode a normalized source map these spans back through their own index map.
 *
 * - Base64 and hex: the span is the whole candidate match, decoded with the
 *   same functions and confidence thresholds as scanTextWithDecoding.
 * - URL: decodeSegments produces the decoded string and its per-unit source
 *   map, the same view the scanner uses. A finding becomes a span only if it
 *   covers a decoded-run unit or a "+" turned into a space (the direct scan
 *   already handles the rest) and its offsets are exact.
 */
export function locateEncodedRuns(text: string, config: GuardConfig, opts?: ScanOptions): EncodedRun[] {
  return locateEncoded(text, config, opts).runs;
}

function hasUnicodeEvasion(findings: readonly Finding[]): boolean {
  return findings.some((f) => (f as { unicode_detected?: unknown }).unicode_detected !== undefined);
}

function locateEncoded(
  text: string,
  config: GuardConfig,
  opts?: ScanOptions,
  state?: DecodeState,
  allowNested = true,
): { runs: EncodedRun[]; evasion: boolean } {
  const runs: EncodedRun[] = [];
  let evasion = false;
  const depth = decodeDepth(config);
  const base64Floor = base64EntropyFloor(config);
  const runScan = (kind: DecodeKind, decoded: string): ScanResult | null =>
    state === undefined
      ? scanTextInternal(decoded, config, withoutTokenOwnership(opts))
      : scanDecoded(state, kind, decoded, config, opts);

  const locate = (
    candidates: EncodedCandidate[],
    decode: (s: string) => DecodingResult | null,
    minConfidence: number,
    kind: "Base64" | "Hex",
  ): void => {
    for (const candidate of candidates) {
      if (state?.exceeded) return;
      const decoded = decode(candidate.text);
      if (!decoded || decoded.confidence < minConfidence) continue;
      const result = runScan(kind, decoded.decoded);
      if (result === null) return;
      let findings = result.safe ? [] : result.findings;
      if (allowNested && depth >= 2) {
        // Same second layer the scanner applies, so the run covers the finding
        // it reports. Run it even when the first layer already has findings: a
        // URL outer only masks its own findings' spans, not the whole source.
        const nested = decodeNestedLayer(
          decoded.decoded,
          runScan,
          () => state?.exceeded === true,
          base64Floor,
        );
        if (nested.wasTruncated) evasion = true;
        findings = [...findings, ...nested.findings.map(({ finding }) => finding)];
      }
      if (findings.length === 0) continue;
      if (hasUnicodeEvasion(findings)) evasion = true;
      const type = decoded.encoding_type as "Base64" | "Hex";
      const encoding_detected: NonNullable<Finding["encoding_detected"]> = type === "Base64"
        ? { type, confidence: decoded.confidence, encoded_length: candidate.text.length, decoded_length: decoded.decoded.length }
        : { type, confidence: decoded.confidence };
      runs.push({
        start: candidate.index,
        end: candidate.index + candidate.text.length,
        severity: highestSeverity(findings),
        decodedMatches: findings.flatMap((f) => (typeof f.match_text === "string" ? [f.match_text] : [])),
        findings: findings.map((f) => ({ ...f, encoding_detected: { ...encoding_detected } })),
      });
    }
  };
  locate(detectBase64Matches(text, base64Floor), tryDecodeBase64, 0.6, "Base64");
  locate(detectHexMatches(text), tryDecodeHex, 0.5, "Hex");

  const locateUrl = (plusAsSpace: boolean): boolean => {
    const url = locateUrlRuns(text, config, plusAsSpace, opts, state, allowNested, base64Floor);
    runs.push(...url.runs);
    if (url.evasion) evasion = true;
    return url.budgetExceeded;
  };
  if (locateUrl(true)) return { runs: [], evasion };
  // "+" is ambiguous: as a space it splits "a+b%40example.com" and would leave
  // "a+" unmasked, so also locate with "+" kept literal. Callers merge overlaps.
  if (text.includes("+") && locateUrl(false)) return { runs: [], evasion };
  return { runs, evasion };
}

function locateUrlRuns(
  text: string,
  config: GuardConfig,
  plusAsSpace: boolean,
  opts?: ScanOptions,
  state?: DecodeState,
  allowNested = true,
  minBase64Entropy = BASE64_ENTROPY_FLOOR,
): { runs: EncodedRun[]; evasion: boolean; budgetExceeded: boolean } {
  if (state?.exceeded) return { runs: [], evasion: false, budgetExceeded: true };
  const segments = decodeSegments(text, { plusAsSpace });
  if (!segments.changed) return { runs: [], evasion: false, budgetExceeded: false };
  const decodedText = segments.decoded;
  const unitStart = segments.map.start;
  const unitEnd = segments.map.end;
  const unitHot = segments.map.hot;

  const runScan = (kind: DecodeKind, decoded: string): ScanResult | null =>
    state === undefined
      ? scanTextInternal(decoded, config, withoutTokenOwnership(opts))
      : scanDecoded(state, kind, decoded, config, opts);
  const result = runScan("URL", decodedText);
  if (result === null) return { runs: [], evasion: false, budgetExceeded: true };
  if (result.was_truncated) return { runs: [], evasion: false, budgetExceeded: false };

  const runs: EncodedRun[] = [];
  const confidence = SENSITIVE_HINT.test(decodedText) ? 0.85 : 0.5;
  const encoding_detected = { type: "URL" as const, confidence };
  let evasion = false;
  if (!result.safe) {
    for (const finding of result.findings) {
      const start = finding.match_start;
      const end = finding.match_end;
      const matched = finding.match_text;
      if (
        typeof start !== "number" || typeof end !== "number" || typeof matched !== "string" ||
        !Number.isInteger(start) || !Number.isInteger(end) ||
        start < 0 || start >= end || end > decodedText.length ||
        decodedText.slice(start, end) !== matched
      ) {
        continue; // synthetic or clipped finding: not attributable
      }
      let hot = false;
      for (let i = start; i < end && !hot; i += 1) hot = unitHot[i];
      if (!hot) continue;
      runs.push({
        start: unitStart[start],
        end: unitEnd[end - 1],
        severity: finding.severity,
        decodedMatches: [matched],
        findings: [{ ...finding, encoding_detected }],
      });
    }
    if (hasUnicodeEvasion(result.findings)) evasion = true;
  }

  if (allowNested && decodeDepth(config) >= 2) {
    // Run even when the first layer already has findings: masking only those
    // findings' spans would leave a nested value elsewhere in the decoded text.
    const nested = decodeNestedLayer(
      decodedText,
      runScan,
      () => state?.exceeded === true,
      minBase64Entropy,
    );
    if (nested.wasTruncated) evasion = true;
    // The inner encoded material is a span of decodedText; the outer map turns
    // it into the source span that masks exactly that material.
    for (const { finding, span } of nested.findings) {
      if (span === null) continue; // not attributable: the scan fails closed
      const sourceSpan = mapSourceSpan(segments.map, span);
      if (sourceSpan === null) continue;
      runs.push({
        start: sourceSpan.start,
        end: sourceSpan.end,
        severity: finding.severity,
        decodedMatches: typeof finding.match_text === "string" ? [finding.match_text] : [],
        findings: [{ ...finding, encoding_detected }],
      });
    }
    if (hasUnicodeEvasion(nested.findings.map(({ finding }) => finding))) evasion = true;
  }
  return { runs, evasion, budgetExceeded: false };
}
