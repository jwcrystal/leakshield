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
  state.units += decoded.length;
  if (state.units > state.limit) {
    state.exceeded = true;
    return null;
  }
  const result = scanTextInternal(decoded, config, opts);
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
 * Detects potential Base64 encoded strings.
 * Looks for:
 * - Length >= 32 characters
 * - Only contains Base64 alphabet (A-Za-z0-9+/=)
 * - Proper padding (0-2 '=' chars at end)
 * - Even length when padded
 */
function detectBase64Matches(text: string): EncodedCandidate[] {
  const candidates: EncodedCandidate[] = [];

  // Pattern for Base64 strings (16+ chars, lowered threshold for security)
  const base64Pattern = /[A-Za-z0-9+/]{16,}={0,2}/g;
  const matches = text.matchAll(base64Pattern);

  for (const match of matches) {
    const candidate = match[0];

    // Skip if it's clearly not Base64
    if (candidate.length % 4 !== 0 && !candidate.endsWith('=')) {
      continue;
    }

    // Check padding validity
    const padCount = (candidate.match(/=/g) || []).length;
    if (padCount > 2) continue;

    // Check if it's likely Base64 (has reasonable entropy)
    const uniqueChars = new Set(candidate).size;
    const entropy = uniqueChars / candidate.length;

    // Low entropy suggests it's not Base64 (e.g., "AAAAAAAAAA...")
    if (entropy < 0.3) continue;

    candidates.push({ text: candidate, index: match.index });
  }

  return candidates;
}


/**
 * Attempts to decode a Base64 string and validate the result.
 * Returns null if decoding fails or result doesn't look like text.
 */
function tryDecodeBase64(encoded: string): DecodingResult | null {
  try {
    // Add padding if missing
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');

    const decoded = Buffer.from(padded, 'base64').toString('utf-8');

    // Validate the decoded result
    if (decoded.length < 10) return null; // Too short

    // Check if it looks like text (contains letters)
    if (!/[a-zA-Z]{2,}/.test(decoded)) return null;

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

/**
 * Detects potential URL-encoded strings.
 * Looks for percent-encoded characters like %20, %2F, etc.
 */
function detectUrlMatches(text: string): EncodedCandidate[] {
  const candidates: EncodedCandidate[] = [];

  // Look for strings with percent-encoded characters (lowered threshold)
  const urlEncodedPattern = /(?:%[0-9A-Fa-f]{2}){1,}/g;
  const matches = text.matchAll(urlEncodedPattern);

  for (const match of matches) {
    const candidate = match[0];

    // Extract a larger context (up to 200 chars around the encoded part)
    const start = Math.max(0, match.index - 50);
    const end = Math.min(text.length, match.index + candidate.length + 50);
    const context = text.slice(start, end);

    candidates.push({ text: context, index: start });
  }

  return candidates;
}

/**
 * Attempts to decode URL-encoded text.
 */
function tryDecodeUrl(encoded: string): DecodingResult | null {
  try {
    const decoded = decodeURIComponent(encoded.replace(/\+/g, ' '));

    if (decoded === encoded) return null; // Nothing was decoded

    const hasSensitivePattern = SENSITIVE_HINT.test(decoded);

    return {
      decoded,
      encoding_type: 'URL',
      confidence: hasSensitivePattern ? 0.85 : 0.5,
    };
  } catch {
    return null;
  }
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

export interface DecodedScanResult extends ScanResult {
  /** Which representation of the input this decoded result came from. */
  source: DecodedSource;
  /** Candidate start in that representation. */
  candidateIndex: number;
  /** Candidate length in that representation. */
  candidateLength: number;
  /** Encoding that produced this result. */
  kind: "Base64" | "URL" | "Hex";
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
 */
export function scanTextWithDecoding(text: string, config: GuardConfig, opts?: ScanOptions): ScanWithDecodingResult {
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
  // way, so decode the folded form too (#46). Decoding never recurses.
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

  for (const source of sources) {
    if (decodeState.exceeded) break;
    const sourceKind: DecodedSource =
      source === text ? "raw" : source === stripped ? "stripped" : "folded";
    // Scan each distinct decoded payload once, even when it came from several
    // candidates; still record a hidden occurrence so attribution can refuse.
    const consider = (
      kind: "Base64" | "URL" | "Hex",
      decoded: DecodingResult,
      candidate: EncodedCandidate,
      minConfidence: number,
    ): void => {
      if (decoded.confidence < minConfidence) return;
      const decodedResult = scanDecoded(decodeState, kind, decoded.decoded, config, opts);
      if (decodedResult === null) return;
      if (!decodedResult.safe) {
        const encoding_detected: NonNullable<Finding["encoding_detected"]> = kind === "Base64"
          ? { type: kind, confidence: decoded.confidence, encoded_length: candidate.text.length, decoded_length: decoded.decoded.length }
          : { type: kind, confidence: decoded.confidence };
        decodedResult.findings.forEach((f) => {
          (f as any).encoding_detected = { ...encoding_detected };
        });
        decodedResults.push({
          ...decodedResult,
          source: sourceKind,
          candidateIndex: candidate.index,
          candidateLength: candidate.text.length,
          kind,
        });
        results.push(decodedResult);
        encodingTypesFound.add(kind);
      }
    };

    // 2. Try Base64 decoding
    for (const candidate of detectBase64Matches(source)) {
      if (decodeState.exceeded) break;
      const hidden = isHiddenOccurrence(source, candidate);
      if (!hidden && !firstSighting("base64", candidate.text)) continue;
      const decoded = tryDecodeBase64(candidate.text);
      if (decoded) consider("Base64", decoded, candidate, 0.6);
    }

    // 3. Try URL decoding
    for (const candidate of detectUrlMatches(source)) {
      if (decodeState.exceeded) break;
      const hidden = isHiddenOccurrence(source, candidate);
      if (!hidden && !firstSighting("url", candidate.text)) continue;
      const decoded = tryDecodeUrl(candidate.text);
      if (decoded) consider("URL", decoded, candidate, 0.5);
    }

    // 4. Try Hex decoding
    for (const candidate of detectHexMatches(source)) {
      if (decodeState.exceeded) break;
      const hidden = isHiddenOccurrence(source, candidate);
      if (!hidden && !firstSighting("hex", candidate.text)) continue;
      const decoded = tryDecodeHex(candidate.text);
      if (decoded) consider("Hex", decoded, candidate, 0.5);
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
    const hidden = locateEncoded(source, config, opts, decodeState);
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
  const decodedMatches = decodedResults.flatMap((result) =>
    result.findings.flatMap((f) => (typeof f.match_text === "string" ? [f.match_text] : [])),
  );
  const directMatches = originalResult.findings.flatMap((f) =>
    typeof f.match_text === "string" ? [f.match_text] : [],
  );
  // A finding whose hidden point sits in the encoded part of the candidate
  // needs a run located in the hidden source that covers that point. A hidden
  // point only in the +/-50 context is a duplicate of the visible run, not a
  // hidden copy, so the ordinary coverage may satisfy it.
  const hiddenDecoded = decodedResults.filter((result) => result.source !== "raw");
  const runCoversHiddenPoint = (result: DecodedScanResult, run: LocatedHiddenRun): boolean => {
    const start = Math.max(run.start, result.candidateIndex);
    const end = Math.min(run.end, result.candidateIndex + result.candidateLength);
    for (let index = start; index < end; index += 1) {
      const rawIndex = strippedIndex === null ? index : strippedIndex[index];
      const sourceText = result.source === "stripped" ? stripped : folded;
      const changed = rawIndex !== undefined && text[rawIndex] !== sourceText[index];
      const gap =
        strippedIndex !== null &&
        index + 1 < end &&
        strippedIndex[index + 1] > strippedIndex[index] + 1;
      if (!changed && !gap) continue;
      // For a URL candidate, only a hidden point inside a percent run is part
      // of the encoded material; context-only changes belong to the visible
      // run variant.
      if (result.kind === "URL" && !percentRangesFor(result.source).some(([rangeStart, rangeEnd]) => index >= rangeStart && index < rangeEnd)) {
        continue;
      }
      return true;
    }
    return false;
  };
  const percentRangesBySource = new Map<DecodedSource, Array<[number, number]>>();
  const percentRangesFor = (source: DecodedSource): Array<[number, number]> => {
    const cached = percentRangesBySource.get(source);
    if (cached !== undefined) return cached;
    const sourceText = source === "stripped" ? stripped : folded;
    const ranges: Array<[number, number]> = [];
    for (const match of sourceText.matchAll(PERCENT_RUNS)) {
      ranges.push([match.index, match.index + match[0].length]);
    }
    percentRangesBySource.set(source, ranges);
    return ranges;
  };
  const hiddenPointInEncodedRegion = (result: DecodedScanResult): boolean => {
    const sourceText = result.source === "stripped" ? stripped : folded;
    const candidateEnd = result.candidateIndex + result.candidateLength;
    const percentRanges = result.kind === "URL" ? percentRangesFor(result.source) : [];
    for (let index = result.candidateIndex; index < candidateEnd; index += 1) {
      const rawIndex = strippedIndex === null ? index : strippedIndex[index];
      const changed = rawIndex !== undefined && text[rawIndex] !== sourceText[index];
      const gap =
        strippedIndex !== null &&
        index + 1 < candidateEnd &&
        strippedIndex[index + 1] > strippedIndex[index] + 1;
      if (!changed && !gap) continue;
      if (result.kind !== "URL") return true;
      if (percentRanges.some(([start, end]) => index >= start && index < end)) return true;
    }
    return false;
  };
  const matchCoveredBy = (decodedMatches: readonly string[], match: string): boolean =>
    decodedMatches.some((decodedMatch) => decodedMatch === match || decodedMatch.includes(match));
  let hiddenAttributable = true;
  for (const result of hiddenDecoded) {
    const candidateStart = result.candidateIndex;
    const candidateEnd = candidateStart + result.candidateLength;
    const needsHiddenRun = hiddenPointInEncodedRegion(result);
    for (const finding of result.findings) {
      const match = finding.match_text;
      if (typeof match !== "string") {
        hiddenAttributable = false;
        break;
      }
      const covered = needsHiddenRun
        ? hiddenRuns.some((run) =>
            run.source === result.source &&
            run.start < candidateEnd && run.end > candidateStart &&
            runCoversHiddenPoint(result, run) &&
            matchCoveredBy(run.decodedMatches, match),
          )
        : runs.some((run) => matchCoveredBy(run.decodedMatches, match)) ||
          directMatches.some((direct) => direct === match || direct.includes(match));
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
  for (const wanted of new Set(decodedMatches)) {
    if (located.has(wanted)) continue;
    let covered = false;
    for (const match of located) {
      if (match.includes(wanted)) {
        covered = true;
        break;
      }
    }
    if (!covered) return false;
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

const PERCENT_RUNS = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * Locates the encoded runs of `text` whose decoded form holds a finding, as
 * exact spans of `text` itself. This is the ONLY place decoded offsets are
 * mapped back to the source, and it works on `text` alone: the zero-width
 * stripped and confusable-folded sources that scanTextWithDecoding also
 * decodes have offsets that do not map back, so runs hidden that way are not
 * located (the caller's strict rescan keeps refusing them).
 *
 * - Base64 and hex: the span is the whole candidate match, decoded with the
 *   same functions and confidence thresholds as scanTextWithDecoding.
 * - URL: the generic decoder's +/-50 window is NOT used, because a clipped
 *   window would mask part of a value and leak the rest. The text is split
 *   into percent runs and literal pieces and decoded into one string with a
 *   decoded-unit to source-range map: literal units map one to one, every
 *   unit of a decoded run maps to the WHOLE run. A finding becomes a span
 *   only if it covers a decoded-run unit or a "+" turned into a space (the
 *   direct scan already handles the rest) and its offsets are exact.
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
): { runs: EncodedRun[]; evasion: boolean } {
  const runs: EncodedRun[] = [];
  let evasion = false;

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
      const result = state === undefined
        ? scanTextInternal(decoded.decoded, config, opts)
        : scanDecoded(state, kind, decoded.decoded, config, opts);
      if (result === null) return;
      if (!result.safe) {
        if (hasUnicodeEvasion(result.findings)) evasion = true;
        const type = decoded.encoding_type as "Base64" | "Hex";
        const encoding_detected: NonNullable<Finding["encoding_detected"]> = type === "Base64"
          ? { type, confidence: decoded.confidence, encoded_length: candidate.text.length, decoded_length: decoded.decoded.length }
          : { type, confidence: decoded.confidence };
        runs.push({
          start: candidate.index,
          end: candidate.index + candidate.text.length,
          severity: highestSeverity(result.findings),
          decodedMatches: result.findings.flatMap((f) => (typeof f.match_text === "string" ? [f.match_text] : [])),
          findings: result.findings.map((f) => ({ ...f, encoding_detected: { ...encoding_detected } })),
        });
      }
    }
  };
  locate(detectBase64Matches(text), tryDecodeBase64, 0.6, "Base64");
  locate(detectHexMatches(text), tryDecodeHex, 0.5, "Hex");

  const locateUrl = (plusAsSpace: boolean): boolean => {
    const url = locateUrlRuns(text, config, plusAsSpace, opts, state);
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
): { runs: EncodedRun[]; evasion: boolean; budgetExceeded: boolean } {
  if (state?.exceeded) return { runs: [], evasion: false, budgetExceeded: true };
  const pieces: string[] = [];
  // Per decoded UTF-16 unit: the source range it maps to, and whether it came
  // from a decoded run or a "+" (only those can hide a finding from the scan).
  const unitStart: number[] = [];
  const unitEnd: number[] = [];
  const unitHot: boolean[] = [];
  let anyHot = false;

  const addLiteral = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) {
      const plus = plusAsSpace && text[i] === "+";
      pieces.push(plus ? " " : text[i]);
      unitStart.push(i);
      unitEnd.push(i + 1);
      unitHot.push(plus);
      if (plus) anyHot = true;
    }
  };

  let cursor = 0;
  for (const match of text.matchAll(PERCENT_RUNS)) {
    const start = match.index;
    const end = start + match[0].length;
    addLiteral(cursor, start);
    cursor = end;
    let decoded: string;
    try {
      decoded = decodeURIComponent(match[0]);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      addLiteral(start, end); // malformed run stays literal
      continue;
    }
    pieces.push(decoded);
    for (let i = 0; i < decoded.length; i += 1) {
      unitStart.push(start);
      unitEnd.push(end);
      unitHot.push(true);
    }
    anyHot = true;
  }
  addLiteral(cursor, text.length);
  if (!anyHot) return { runs: [], evasion: false, budgetExceeded: false };

  const decodedText = pieces.join("");
  const result = state === undefined
    ? scanTextInternal(decodedText, config, opts)
    : scanDecoded(state, "URL", decodedText, config, opts);
  if (result === null) return { runs: [], evasion: false, budgetExceeded: true };
  if (result.safe || result.was_truncated) return { runs: [], evasion: false, budgetExceeded: false };

  const runs: EncodedRun[] = [];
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
    const encoding_detected = { type: "URL" as const, confidence: SENSITIVE_HINT.test(decodedText) ? 0.85 : 0.5 };
    runs.push({
      start: unitStart[start],
      end: unitEnd[end - 1],
      severity: finding.severity,
      decodedMatches: [matched],
      findings: [{ ...finding, encoding_detected }],
    });
  }
  return { runs, evasion: hasUnicodeEvasion(result.findings), budgetExceeded: false };
}
