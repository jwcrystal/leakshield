import { describe, it, expect } from "vitest";
import { decodeSegments } from "../src/scanner/encoding.js";
import { foldConfusables } from "../src/scanner/unicode.js";

describe("decodeSegments", () => {
  it("decodes percent runs and maps every unit back to the whole run", () => {
    const out = decodeSegments("a%41b");
    expect(out.decoded).toBe("aAb");
    expect(out.changed).toBe(true);
    expect(out.map.start).toEqual([0, 1, 4]);
    expect(out.map.end).toEqual([1, 4, 5]);
    expect(out.map.hot).toEqual([false, true, false]);
  });

  it("reads '+' both as a space and literally", () => {
    const space = decodeSegments("a+b", { plusAsSpace: true });
    expect(space.decoded).toBe("a b");
    expect(space.map.hot).toEqual([false, true, false]);
    expect(space.map.start).toEqual([0, 1, 2]);
    expect(space.changed).toBe(true);

    const literal = decodeSegments("a+b", { plusAsSpace: false });
    expect(literal.decoded).toBe("a+b");
    expect(literal.changed).toBe(false);
  });

  it("leaves only a malformed run literal and decodes the rest", () => {
    const out = decodeSegments("%FF %41");
    expect(out.decoded).toBe("%FF A");
    expect(out.changed).toBe(true);
    expect(out.map.hot).toEqual([false, false, false, false, true]);
  });

  it("keeps a bad escape literal without hiding the escapes around it", () => {
    const leading = decodeSegments("%FF%41%42");
    expect(leading.decoded).toBe("%FFAB");
    expect(leading.changed).toBe(true);
    expect(leading.map.hot).toEqual([false, false, false, true, true]);

    const middle = decodeSegments("%41%FF%42");
    expect(middle.decoded).toBe("A%FFB");
    expect(middle.map.hot).toEqual([true, false, false, false, true]);

    const continuation = decodeSegments("%C3%28");
    expect(continuation.decoded).toBe("%C3(");
    expect(continuation.map.hot).toEqual([false, false, false, true]);
  });

  it("decodes a truncated multi-byte sequence as literal escapes only", () => {
    const truncated = decodeSegments("%E2%82");
    expect(truncated.decoded).toBe("%E2%82");
    expect(truncated.changed).toBe(false);
    expect(truncated.map.hot).toEqual([false, false, false, false, false, false]);

    const complete = decodeSegments("%E2%82%AC");
    expect(complete.decoded).toBe("\u20ac");
    expect(complete.map.start).toEqual([0]);
    expect(complete.map.end).toEqual([9]);
  });

  it("keeps retained spans verbatim and reports them in decoded coordinates", () => {
    const out = decodeSegments("%41T%42", { retain: [{ start: 3, end: 4 }] });
    expect(out.decoded).toBe("ATB");
    expect(out.retained).toEqual([{ start: 1, end: 2 }]);
    // The retained "%" would have decoded if it were not retained.
    const opaque = decodeSegments("%41%00%42", { retain: [{ start: 3, end: 6 }] });
    expect(opaque.decoded).toBe("A%00B");
    expect(opaque.retained).toEqual([{ start: 1, end: 4 }]);
  });

  it("maps both halves of a surrogate pair to the run that produced them", () => {
    const out = decodeSegments("%F0%9F%98%80");
    expect(out.decoded).toBe("\u{1F600}");
    expect(out.map.start).toEqual([0, 0]);
    expect(out.map.end).toEqual([12, 12]);
    expect(out.map.hot).toEqual([true, true]);
  });

  it("reports no change for text with nothing to decode", () => {
    const out = decodeSegments("plain text, no escapes");
    expect(out.decoded).toBe("plain text, no escapes");
    expect(out.changed).toBe(false);
    expect(out.map.hot.some(Boolean)).toBe(false);
  });
});

describe("foldConfusables", () => {
  it("is length-preserving on the stripped text", () => {
    const cyrillicA = String.fromCharCode(0x430);
    const greekOmicron = String.fromCharCode(0x3bf);
    for (const sample of [
      `a${cyrillicA}b`,
      `${greekOmicron}x`,
      `mix${cyrillicA}${greekOmicron}ed`,
      "plain ascii",
      "\u{1F600}",
    ]) {
      expect(foldConfusables(sample).length).toBe(sample.length);
    }
  });
});
