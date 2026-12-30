/**
 * Detected values inside file names that a host derives from user text.
 *
 * Claude Code names a plan file after the prompt: lower case, every other
 * character as "-", cut at 40 characters, then two random words. The path then
 * goes to the model, with a pasted key in a spelling no detector knows. Only
 * the values already detected in the session can tell such a name apart from
 * an ordinary one, so this compares their slugs with the file name.
 */
import type { FindingType } from "../types.js";

const EXTENSION = ".md";
/** Longest file name on common file systems; also bounds the backward walk. */
const MAX_NAME_CHARS = 255;
/** A slug shorter than this is not compared: it would match ordinary words. */
const MIN_CHARS = 4;
/**
 * How much of a cut value must match. A long part counts in any name. A
 * shorter one counts only where Claude Code cuts, right before the random
 * words: `password: x` must not mask the start of `password-reset.md`.
 */
const LONG_PART_CHARS = 12;
const SHORT_PART_CHARS = 8;
/** The cut by length is at 40 characters; a few less allow for a dropped "-". Down to MIN_CHARS counts here. */
const MIN_CUT_POSITION = 36;
const RANDOM_WORDS = /^-[a-z]+-[a-z]+$/;

export interface SlugMatch {
  start: number;
  end: number;
  type: FindingType;
}

function isSlugChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
}

function slugOf(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, MAX_NAME_CHARS);
}

/** Whether the first `length` characters of a slug, found at `at`, are a value cut short and not a coincidence. */
function isCutValue(name: string, at: number, length: number): boolean {
  if (length >= LONG_PART_CHARS) return true;
  if (length < MIN_CHARS || !RANDOM_WORDS.test(name.slice(at + length))) return false;
  return length >= SHORT_PART_CHARS || at + length >= MIN_CUT_POSITION;
}

/** Slugs of a growing set of values, grouped by their first characters. */
export class SlugIndex {
  private readonly byStart = new Map<string, Map<string, FindingType>>();

  add(value: string, type: FindingType): void {
    const slug = slugOf(value);
    if (slug.length < MIN_CHARS) return;
    const start = slug.slice(0, MIN_CHARS);
    let group = this.byStart.get(start);
    if (group === undefined) this.byStart.set(start, (group = new Map()));
    if (!group.has(slug)) group.set(slug, type);
  }

  /** The longest match at every position of every file name in `text`. */
  matches(text: string): SlugMatch[] {
    const found: SlugMatch[] = [];
    if (this.byStart.size === 0) return found;
    for (let dot = text.indexOf(EXTENSION); dot !== -1; dot = text.indexOf(EXTENSION, dot + 1)) {
      let from = dot;
      while (from > 0 && dot - from < MAX_NAME_CHARS && isSlugChar(text.charCodeAt(from - 1))) from -= 1;
      const name = text.slice(from, dot);
      for (let at = 0; at + MIN_CHARS <= name.length; at += 1) {
        const group = this.byStart.get(name.slice(at, at + MIN_CHARS));
        if (group === undefined) continue;
        let longest = 0;
        let type: FindingType | undefined;
        for (const [slug, slugType] of group) {
          let length = MIN_CHARS;
          while (length < slug.length && slug[length] === name[at + length]) length += 1;
          if (length < slug.length) {
            if (name[at + length - 1] === "-") length -= 1;
            // The random word after the cut may begin like the value goes on.
            if (!isCutValue(name, at, length)) length = Math.max(0, slug.lastIndexOf("-", length - 1));
            if (!isCutValue(name, at, length)) continue;
          }
          if (length <= longest) continue;
          longest = length;
          type = slugType;
        }
        if (type !== undefined) found.push({ start: from + at, end: from + at + longest, type });
      }
    }
    return found;
  }
}
