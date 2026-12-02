# Split findings around owned placeholders

- Status: implemented (code review pending)
- Date: 2026-12-01
- Issue: [#157](https://github.com/jwcrystal/leakshield/issues/157)
- Supersedes: the earlier restore-on-overlap draft (blocked in design review)
- Related: #154 (closed), #147 (closed); 0.5.4 changelog entries for the
  exact-placeholder exemptions.

## Problem

A model-bound request is refused whole when one detected finding overlaps an
already-issued placeholder (an "owned token"). The refusal is fail-closed and
safe, but it aborts the request. For `compaction` this means the session cannot
compact: replayed history is exactly where issued placeholders and prose
coexist, so a single crossing finding stops the turn.

Observed trigger (issue #157): a replayed reasoning part contained a truncated
placeholder-shaped literal and, later on the same line, a valid issued
placeholder. `db-connection-ado` matched from `Data Source=…;` through the
password value to the next `;` (2,826 chars), so the finding span covered the
valid placeholder. `protectStringTx` returned `token_overlap` and compaction
aborted.

Rule-level boundary fixes were tried and rejected: whitespace and backticks are
not ADO delimiters, so stopping a password value at either one exempts a real
password tail and breaks the conservative cases in
`tests/pseudonymization.test.ts` (#154).

## Proposed change

Normalize every actionable finding span by splitting it at owned-token
boundaries. Mask the fragments; leave the owned tokens whole.

This replaces the `token_overlap` refusal for cross-token findings. It does not
restore or re-scan any placeholder, so it keeps the existing single-pass
restoration semantics and never expands a mapping original.

### Algorithm

After actionable spans are built (including repeat occurrences), transform each
span before staging:

```
for each actionable span:
  fragments = []
  cursor = span.start
  for token in owned.spans sorted by start, where token.end > span.start
                                                   and token.start < span.end:
    if token.start > cursor:
      fragments.push([cursor, min(token.start, span.end)])
    cursor = max(cursor, token.end)
    if cursor >= span.end: break
  if cursor < span.end:
    fragments.push([cursor, span.end])
  replace span with its non-empty fragments
  // each fragment keeps the span's category and severity
```

- A token that only partially overlaps the span is preserved whole; the
  fragment boundary is the token boundary. The part of the finding inside the
  token is the token interior (already pseudonymized, never plaintext), so it
  needs no masking.
- Fragments are staged with `stageToken` exactly like ordinary findings and
  substituted in order; the output is fragment-token, owned-token,
  fragment-token, …
- `detectedValues` / `detectedOriginals` keep the full source spelling of the
  finding, not the fragments. That keeps repeat detection and the independent
  absence check working across strings.
- Repeat occurrences are coalesced into disjoint intervals as they arrive,
  without blocking on actionable spans or owned tokens: a contained occurrence
  adds no coverage and is dropped without allocating. After collection,
  union-merge the coalesced intervals with actionable spans (the same sort +
  union + severity arbitration as the finding merge), extend any span that
  touches a preserved marker to the whole marker, and only then split around
  owned tokens. A repeat that partially intersects another finding must be
  covered as part of the merged span; skipping it would let the other finding's
  substitution break the full spelling and hide an unmasked tail.
- A JSON walk retries once when a crossing finding is detected: a string
  visited before the one that detected the value would otherwise split the
  repeat around the token and leave its tail visible. The retry seeds every
  value from the first pass; the output checks still run on the retry.
- If an occurrence cannot be covered after merging (missing span, plaintext
  gap), refuse instead of relying on the full spelling disappearing after
  substitution.

### Verification coverage

Both residual checks currently require an occurrence to sit inside one token:
`containedInAnySpan` in `protectStringTx` and `everyOccurrenceCovered` in
`src/decision/value-search.ts`. A finding or repeat that is fully covered by
two adjacent validated tokens (for example a custom rule matching the `][`
boundary) has no fragments to mask and would still be rejected.

- Add a dedicated `coveredByUnion(start, end, spans)` helper: sort the
  validated token spans, advance while the next span starts at or before the
  current covered position, and require the whole occurrence to be covered.
- Do not change `containedInAnySpan` itself: impact analysis rates it CRITICAL
  (numbers, transport metadata and other callers) and its single-span contract
  must stay. Use the new helper only in the residual check at
  `src/decision/pseudonymization.ts:1017`.
- Add a dedicated `everyOccurrenceCoveredByUnion` method to the
  `ValueSearch` interface and implementation, and use it only in the two
  residual checks. Keep `everyOccurrenceCovered` and its existing tests
  unchanged; its single-span contract is pinned by `tests/value-search.test.ts`.
- Never bridge a plaintext gap: if the next span starts after the covered
  position, the occurrence is not covered and must still be masked or refused.

### Why this is safe

- The non-token parts of every finding are masked; the token interior is
  already masked. Nothing in the finding stays in plaintext.
- No string replacement is involved: fragments are sliced by source
  coordinates, so `$&`, `$'`, backtick-dollar and other replacement
  metacharacters cannot corrupt the result.
- Restoration stays single-pass and exact: each fragment token restores to its
  source substring, and the owned token restores to its secret. A mapping
  original that contains another registered placeholder is left literal, as it
  is today.
- Budgets do not expand: the fragments together are at most the original span;
  no intermediate restored value is materialized. More tokens per finding can
  hit `maxEntriesPerSession`; that is a safe refusal, not a leak.
- Coverage is verified by a contiguous union of validated tokens, never across
  a plaintext gap. A skipped repeat or an adjacent-token finding cannot pass
  unless every character of the occurrence is covered.
- The only rule change is the generic-secret shell-word continuation described
  below; #154's exact-placeholder exemptions and all conservative shapes remain
  in force for non-crossing cases.

## Behavior change

Cross-token findings that used to refuse now succeed with the token preserved
and the surrounding parts masked. This is strictly more masking, never less,
and restoration is exact. Tests that assert `token_overlap` for those shapes
must change to assert:

1. `ok`;
2. no plaintext of the non-token parts in the output;
3. the output contains the owned token unchanged;
4. restoring the produced tokens reproduces the original span under the
   existing single-pass restoration semantics (not byte equality with the
   token-bearing input).

This is a deliberate supersession of #154's refusal behavior, in the same
direction as #154's option 2, but implemented by splitting rather than
restoring-and-rescanning so token identity and single-pass restoration stay
untouched.

## Edge cases

- Partial overlap at either edge: split at the whole token boundary; the token
  stays intact, the outside fragment is masked.
- Multiple owned tokens in one span: one fragment between each pair, plus the
  edges; all tokens stay intact.
- Finding wholly inside an owned token: already exempt before this change; no
  fragments. A finding or repeat wholly covered by the contiguous union of two
  adjacent owned tokens also yields no fragments and is accepted by the union
  coverage check.
- Preserved unknown markers: the existing whole-marker extension applies;
  preserved markers are not owned, so they stay inside the fragment and are
  masked with it (current behavior).
- Repeat occurrences: collect them without blocking on actionable spans or
  owned tokens, union-merge them with the actionable spans, then split. A
  repeat that only partially intersects another finding must not be skipped;
  the merged span covers the tail.
- Plaintext gap between two tokens: the union is not contiguous, so the
  occurrence is not covered and must still be masked or refused; never treat a
  gap as covered.
- Short fragments (for example a `Password=` key) become their own tokens. This
  is noise, not a leak; keep it conservative rather than add a
  sensitive-looking heuristic.
- SGP1 and SGP2 tokens: both are split the same way.
- Nested token mappings: not expanded; an original that literally contains a
  placeholder stays literal, matching today's single-pass restore.

## Test plan

Unit tests in `tests/pseudonymization.test.ts` (extend the #154 block):

- Issue #157 geometry: an ADO match crossing a truncated literal and a later
  valid issued placeholder. Assert `ok`, the owned token unchanged, the prefix
  and suffix masked, no plaintext, and exact restoration.
- The existing #154 refused shapes (token glued to a suffix, NBSP/CRLF/backtick
  tails, quoted values, multiple password fields): assert split-masked and
  restorable instead of `token_overlap`.
- Partial overlap at both edges of a token.
- Multiple owned tokens in one finding.
- Repeat occurrence crossing a token in a later JSON string (the
  boundary-sensitive custom-rule scenario); assert no
  `residual_sensitive_content` and no plaintext.
- Repeat that only partially intersects another finding: rule 1 detects a
  boundary-sensitive value containing an owned token, rule 2 detects a substring
  of the tail, both strings are present, both traversal orders; assert the
  entire tail is masked and no plaintext remains.
- Two adjacent owned tokens with a custom rule matching the `][` boundary, and a
  repeat of that shape; assert accepted. Partial intersections with both tokens
  are covered; a plaintext gap between tokens must still be masked or refused.
- Overlapping repeat occurrences with different detected values.
- Preserved unknown markers alongside owned tokens.
- Replacement metacharacters in the surrounding text (`$&`, `$'`, backtick).
- SGP1 and SGP2.
- ASCII `...` and Unicode `…` truncated literals.
- Semicolon-containing unquoted values (`password=abc;defghijk`,
  `password=abcdefgh;secondpart`) are masked whole; a quoted value with a glued
  tail is masked whole.
- High-multiplicity repeat: a custom `^a+$` rule over `a`-runs 8..71 followed by
  a 50k `a` string; the coalescer keeps output bounded and restoration exact.
- Budgets: many fragments / entry limit; no expansion.

Replay test:

- Build a sanitized synthetic tree with the same geometry (no private session
  history) and run `protectJsonForModel`. Assert no `token_overlap`, no
  plaintext, and exact restoration of the produced tokens.

Verification:

- `npx vitest run`
- `npx tsc --noEmit`
- A read-only replay of the original session geometry outside the test suite.

## Alternatives considered

- Rule-level value boundary: rejected. Whitespace and backticks are not ADO
  delimiters; it leaks tails and breaks the NBSP regression.
- Length cap on the ADO match: rejected. It under-masks long passwords and
  leaks the tail; the plugin has no generic high-entropy rule to catch it.
- Restore-on-overlap (earlier draft): blocked in design review. Partial token
  overlaps corrupt restoration; string replacement interprets metacharacters;
  recursive expansion changes single-pass semantics; repeat handling still
  refuses; expansion is allocated before budget checks.
- Global restore-before-rescan: removes the class but changes token identity on
  every replay and rewrites history each turn. Rejected for cache stability and
  mapping churn.

## Implementation notes

- `repeatOccurrences` coalesces every occurrence into a sorted set of disjoint
  intervals instead of allocating one span per occurrence; a contained
  occurrence is dropped before allocation, but still updates the containing
  interval's category when it outranks it (highest-severity selection). The
  caller union-merges and splits. `Transaction.crossTokenDetected` triggers one
  extra JSON pass seeded with the first pass's detected values.
- `generic-secret` reads a quoted value's glued continuation with
  `[^ \t\n]*`, and the unquoted value with `[^ \t\n]{8,}` (first character not
  quote, `$`, or `*`). This keeps NBSP/VT/FF/lone CR inside the shell word,
  keeps `;` inside dotenv/YAML values (it is not a universal delimiter), and
  masks a tail after a closing quote instead of leaving it visible. A trailing
  `;` on an issued placeholder is stripped by `isIssuedPlaceholderValue` before
  the exact check.
- Verification coverage uses new `coveredByUnion` in `value-search.ts` and
  `ValueSearch.everyOccurrenceCoveredByUnion`; `containedInAnySpan` and the
  existing `everyOccurrenceCovered` contract are untouched.
- Regression tests cover the #157 ADO geometry, the partial-repeat/union-merge
  case in both JSON traversal orders, adjacent-token coverage, a plaintext gap,
  the #154 shapes, and the union coverage method.

## Rollout

- Bug fix; next patch release (0.5.6) after implementation and review.
- Blocking review by `openai/gpt-6.1-sol#high` before merge.
- CI remains the gate: `npx vitest run`, `npx tsc --noEmit`.
