/**
 * Detected values inside file names that a host derives from user text.
 *
 * Claude Code names a plan file after the prompt: the first four words, lower
 * case, every other character as "-", cut at 40 characters, then two random
 * words (measured on 2.1.358). The path then goes to the model, with a pasted
 * key in a spelling no detector knows. Only the values already detected in the
 * session can tell such a name apart from an ordinary one, so this compares
 * their slugs with the file name.
 */
import type { FindingType } from "../types.js";

const EXTENSION = ".md";
/** Longest file name on common file systems; also bounds the backward walk. */
const MAX_NAME_CHARS = 255;
/** Longer than any slug Claude Code writes, so the rest of a value adds nothing. */
const MAX_SLUG_CHARS = 64;
/** A slug shorter than this is not compared: it would match ordinary words. */
const MIN_CHARS = 4;
/** From this length on, the start of a value or a value inside a word is no coincidence in any name. */
const LONG_CHARS = 20;
/** The cut by length is at 40 characters; a few less allow for a dropped "-". */
const MIN_CUT_POSITION = 36;
const MAX_CUT_POSITION = 40;
/** What follows the prompt in a plan file name; a subagent's plan also has its id. */
const RANDOM_WORDS = /-[a-z]+-[a-z]+(?:-agent-[a-f0-9]{6,})?$/;
/**
 * How the values of the built-in rules begin when they hold more than the
 * secret. A name with only this part, or less, says nothing about the secret.
 */
const LABEL =
  /^(?:(?:password|passwd|secret|private_key|client_secret|aws_secret_access_key|aws_secret_key|aws.?secret|secretAccessKey|aws.?access)(?=\s*[:=])|bearer(?=\s)|-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----)/i;
const LABELLED_TYPES: ReadonlySet<FindingType> = new Set<FindingType>(["SECRET", "TOKEN"]);
/** Longer than the slug of any label with the "-" and one character of the secret. */
const MAX_LABELLED_CHARS = 32;

export interface SlugMatch {
  start: number;
  end: number;
  type: FindingType;
}

interface Range {
  start: number;
  end: number;
}

function isSlugChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
}

function isAlphanumeric(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
}

function slugOf(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, MAX_SLUG_CHARS);
}

function sharedStart(slug: string, text: string, at: number, end: number): number {
  const limit = Math.min(slug.length, end - at);
  let length = 0;
  while (length < limit && slug.charCodeAt(length) === text.charCodeAt(at + length)) length += 1;
  return length;
}

/** Slugs of a growing set of values. The cost of a lookup does not depend on how many share a start. */
export class SlugIndex {
  /** Whole slugs. */
  private readonly whole = new Map<string, FindingType>();
  /** What is left of a value of several words when the name ends between two of them. */
  private readonly wordCuts = new Map<string, FindingType>();
  private readonly starts = new Set<string>();
  /** The starts, up to `MAX_LABELLED_CHARS`, that hold more of a value than its label. */
  private readonly telling = new Set<string>();
  /** The keys of `whole`, in code unit order. */
  private readonly sorted: string[] = [];

  add(value: string, type: FindingType): void {
    const slug = slugOf(value);
    if (slug.length < MIN_CHARS) return;
    const label = LABELLED_TYPES.has(type) ? LABEL.exec(value)?.[0] : undefined;
    const least = label === undefined ? MIN_CHARS : slugOf(label).length + 2;
    if (slug.length < least) return;
    for (let size = least; size <= Math.min(slug.length, MAX_LABELLED_CHARS); size += 1) {
      this.telling.add(slug.slice(0, size));
    }
    if (!this.whole.has(slug)) {
      this.whole.set(slug, type);
      this.starts.add(slug.slice(0, MIN_CHARS));
      this.sorted.splice(this.lowerBound(slug, 0, slug.length), 0, slug);
    }
    // Another spelling with the same slug may have other gaps.
    // The name holds four words, so at most three gaps matter.
    const gaps = /\s+/g;
    for (let count = 0; count < 3; count += 1) {
      const gap = gaps.exec(value.slice(0, 1_024));
      if (gap === null) break;
      const part = slugOf(value.slice(0, gap.index));
      if (part.length >= least && part !== slug && !this.wordCuts.has(part)) this.wordCuts.set(part, type);
    }
  }

  /** Every match in the file names of `text`. `markers` are placeholders, which may be part of a name. */
  matches(text: string, markers: readonly Range[] = []): SlugMatch[] {
    const found: SlugMatch[] = [];
    if (this.whole.size === 0) return found;
    let nextMarker = 0;
    for (let dot = text.indexOf(EXTENSION); dot !== -1; dot = text.indexOf(EXTENSION, dot + 1)) {
      if (isAlphanumeric(text.charCodeAt(dot + EXTENSION.length))) continue;
      while (nextMarker < markers.length && markers[nextMarker].end <= dot) nextMarker += 1;
      let marker = nextMarker - 1;
      const pieces: Range[] = [];
      let from = dot;
      let end = dot;
      for (;;) {
        while (from > 0 && dot - from < MAX_NAME_CHARS && isSlugChar(text.charCodeAt(from - 1))) from -= 1;
        pieces.push({ start: from, end });
        if (marker < 0 || markers[marker].end !== from || dot - from >= MAX_NAME_CHARS) break;
        from = end = markers[marker].start;
        marker -= 1;
      }
      const words = RANDOM_WORDS.exec(text.slice(pieces[0].start, dot));
      const plan = words === null ? -1 : pieces[0].start + words.index;
      for (const piece of pieces) this.matchPiece(text, piece, plan, pieces.length > 1 ? -1 : from, found);
    }
    return found;
  }

  /**
   * `plan` is where the random words begin, or -1 when the name has none.
   * `nameStart` is -1 when a placeholder hides how long the name was.
   */
  private matchPiece(text: string, piece: Range, plan: number, nameStart: number, found: SlugMatch[]): void {
    for (let at = piece.start; at + MIN_CHARS <= piece.end; at += 1) {
      if (!this.starts.has(text.slice(at, at + MIN_CHARS))) continue;
      const shared = this.longestSharedStart(text, at, piece.end);
      const atWordStart = at === piece.start || text[at - 1] === "-";
      let length = 0;
      let type: FindingType | undefined;
      for (let size = shared; size >= MIN_CHARS && type === undefined; size -= 1) {
        const end = at + size;
        const slug = text.slice(at, end);
        const wholeType = this.whole.get(slug);
        const atWordEnd = end === piece.end || text[end] === "-";
        if (wholeType !== undefined && (size >= LONG_CHARS || plan !== -1 || (atWordStart && atWordEnd))) {
          type = wholeType;
        } else if (end === plan) {
          type = this.wordCuts.get(slug)
            ?? (nameStart === -1 || (end - nameStart >= MIN_CUT_POSITION && end - nameStart <= MAX_CUT_POSITION) ? this.typeOfStart(slug) : undefined);
        } else if (size >= LONG_CHARS && size === shared && this.isTelling(slug.slice(0, 1 - MIN_CHARS))) {
          // One character after a label may agree by chance in an ordinary name.
          type = this.typeOfStart(slug);
        }
        if (type !== undefined) length = size;
      }
      if (type !== undefined) found.push({ start: at, end: at + length, type });
    }
  }

  /** First position in `sorted` whose slug is not below the text range. */
  private lowerBound(text: string, at: number, end: number): number {
    const key = text.slice(at, Math.min(end, at + MAX_SLUG_CHARS));
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.sorted[middle] < key) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /** The slug that shares the longest start with a text is next to its place in the order. */
  private longestSharedStart(text: string, at: number, end: number): number {
    const place = this.lowerBound(text, at, end);
    let longest = 0;
    for (const slug of [this.sorted[place - 1], this.sorted[place]]) {
      if (slug !== undefined) longest = Math.max(longest, sharedStart(slug, text, at, end));
    }
    return longest;
  }

  private isTelling(start: string): boolean {
    return start.length > MAX_LABELLED_CHARS || this.telling.has(start);
  }

  private typeOfStart(start: string): FindingType | undefined {
    if (!this.isTelling(start)) return undefined;
    const slug = this.sorted[this.lowerBound(start, 0, start.length)];
    return slug?.startsWith(start) ? this.whole.get(slug) : undefined;
  }
}
