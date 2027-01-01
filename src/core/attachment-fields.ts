/**
 * Field classification for attachment parts under `attachments: "allow"`
 * (issue #172). "Allow" vouches for the attachment's bytes, not for the text
 * around them, so each part is split into:
 *
 * - opaque slots: inline bytes, plus links, ids and protocol values that were
 *   checked and found clean. They cross verbatim — rewriting one would break
 *   the request — so a sensitive one refuses the attachment instead. A
 *   file name without a real finding crosses too (see isEverydayName);
 * - everything else (file name, title, metadata, unknown fields and object
 *   keys), which stays in the body and is masked like ordinary text.
 *
 * Shared by the wire dialects and the session layer; host-neutral.
 */

/** Content-free reason an attachment cannot cross. */
export type AttachmentRefusalCode = "attachment-url" | "attachment-field" | "attachment-payload";

/** Session-aware, non-committing safety checks. */
export interface AttachmentChecks {
  /** A link or protocol value: the opt-in URL rule does not apply. */
  isTransportSafe(text: string): boolean;
  /** Like isTransportSafe, without the payment-card rule. */
  isTransportSafeIgnoringCards(text: string): boolean;
  /** Ordinary text, every rule. */
  isTextSafe(text: string): boolean;
  /** A number, which masking never rewrites. See createNumberCheck. */
  isNumberSafe(value: number): boolean;
}

/** A field inside an attachment part, as keys from the part record. */
export type AttachmentSlot = readonly string[];

export interface InspectedAttachment {
  readonly part: Record<string, unknown>;
  readonly opaque: readonly AttachmentSlot[];
  /** File names whose stem is masked while the extension stays readable. */
  readonly names: readonly { slot: AttachmentSlot; stem: string; extension: string }[];
}

/** Records that hold attachment fields, in any supported dialect. */
const CONTAINER_KEYS = new Set(["file", "image_url", "source", "media", "image"]);
/** Bare values here are inline base64. */
const DATA_KEYS = new Set(["data", "file_data", "uri", "image"]);
/** Bare values here are links; some gateways also accept raw base64 images. */
const LINK_KEYS = new Set(["url", "image_url", "file_url"]);
const PROTOCOL_KEYS = new Set([
  "type", "detail", "media_type", "mediaType", "mimeType", "mime", "format", "kind", "provider", "file_id",
]);
const NAME_KEYS = new Set(["filename", "name", "title"]);

/** Base64 prefixes of PNG, JPEG, GIF, WebP and PDF. */
const MEDIA_MAGIC = /^(?:iVBOR|\/9j\/|R0lGOD|UklGR|JVBER)/;

/**
 * Extensions providers use to pick a parser. `.md` is absent on purpose: plan
 * file names have their own masking rule.
 */
const KEPT_EXTENSION =
  /\.(?:pdf|png|jpe?g|gif|webp|avif|bmp|tiff?|heic|svg|docx?|xlsx?|pptx?|odt|rtf|csv|tsv|txt|json|xml|ya?ml|html?|zip|mp3|wav|m4a|mp4|mov|webm)$/i;

/**
 * Whole path segments (or file stems) that are snowflake ids. One in ten passes the
 * payment-card checksum by chance. No card number of this length starts with
 * 1, so those are ids on any host; other leading digits only on Discord's.
 */
const SNOWFLAKE_SEGMENT = /(?<=\/)1\d{16,18}(?=\/|$|\.(?:png|jpe?g|gif|webp|avif|json)$)/g;
const DISCORD_SEGMENT = /(?<=\/)\d{17,19}(?=\/|$|\.(?:png|jpe?g|gif|webp|avif|json)$)/g;
const DISCORD_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** Epoch times in milli-, micro- or nanoseconds; no card number has this form. */
const EPOCH_NUMBER = /^1(?:\d{12}|\d{15}|\d{18})$/;

/**
 * Times inside a link or file name: epoch milli- or microseconds, and calendar
 * times such as `20261230-153045` or `2026-12-30 153045` (optional
 * milliseconds). One in ten passes the payment-card checksum by chance; no
 * card number of these lengths starts with 1, 19 or 20. The date is either
 * eight digits or `dddd-dd-dd`, so it cannot match inside a grouped card
 * number, and a match never starts inside a percent escape such as `%20`.
 */
const TIME_TEXT = new RegExp(
  String.raw`(?:(?<![\d%])(?<!%[0-9a-f])|(?<=%[0-9a-f]{2}))` +
    String.raw`(?:1\d{12}(?:\d{3})?|(?:19\d{2}|20[0-4]\d)(-?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:[- ]|%20)?` +
    String.raw`(?:[01]\d|2[0-3])(-?)[0-5]\d\2[0-5]\d(?:-?\d{3})?)(?!\d)`,
  "gi",
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Linear, non-backtracking: payloads can be tens of megabytes. */
export function isBase64Text(text: string): boolean {
  return !/[^A-Za-z0-9+/_=\r\n-]/.test(text);
}

function isDataUrlPayload(text: string): boolean {
  return !/[^A-Za-z0-9+/_=\r\n%-]/.test(text) && !/%(?!2B|2F|3D)/i.test(text);
}

const isByte = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;

/** Bytes as JSON: a number array, `{"0":137,…}`, or Node's Buffer form. */
function isByteValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(isByte);
  if (!isRecord(value)) return false;
  if (value.type === "Buffer") return Object.keys(value).length === 2 && isByteValue(value.data);
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key, index) => key === String(index) && isByte(value[key]));
}

/** Decodes every percent-escape run; malformed bytes never hide the rest. */
function percentDecode(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
}

/** The spellings a receiver may read: raw, decoded (nested too), `+` as space. */
function spellings(text: string): Set<string> {
  const out = new Set([text]);
  let current = text;
  for (let depth = 0; depth < 3; depth++) {
    const decoded = percentDecode(current);
    if (decoded === current) break;
    out.add(decoded);
    current = decoded;
  }
  const query = text.indexOf("?");
  if (query >= 0 && text.includes("+", query)) {
    out.add(percentDecode(text.slice(0, query) + text.slice(query).replaceAll("+", " ")));
  }
  return out;
}

function snowflakePattern(link: string): RegExp {
  const host = URL.canParse(link) ? new URL(link).hostname : "";
  return DISCORD_HOSTS.has(host) ? DISCORD_SEGMENT : SNOWFLAKE_SEGMENT;
}

function isLinkSafe(text: string, checks: AttachmentChecks): boolean {
  for (const spelling of spellings(text)) {
    if (checks.isTransportSafe(spelling)) continue;
    const end = spelling.search(/[?#]/);
    const path = end < 0 ? spelling : spelling.slice(0, end);
    const withoutIds = (path.replace(snowflakePattern(text), "id") + spelling.slice(path.length)).replace(TIME_TEXT, "time");
    if (withoutIds === spelling) return false;
    if (!checks.isTransportSafe(withoutIds) || !checks.isTransportSafeIgnoringCards(spelling)) return false;
  }
  return true;
}

/**
 * True when every finding in a file name is a time read as a card number. The
 * stem is checked as well: a rule may match only without the extension. Every
 * other rule sees the original text, so its context is intact.
 */
function isEverydayName(name: string, stem: string, checks: AttachmentChecks): boolean {
  return [name, stem].every((text) => {
    if (text === "" || checks.isTextSafe(text)) return true;
    const withoutTimes = text.replace(TIME_TEXT, "time");
    return withoutTimes !== text && checks.isTextSafe(withoutTimes) && checks.isTransportSafeIgnoringCards(text);
  });
}

/** Bounds of the preflight, so hostile or odd metadata cannot overflow or stall it. */
const MAX_DEPTH = 64;
const MAX_DISTINCT_NUMBERS = 20_000;

/**
 * Number check for one request. Repeated values are scanned once; past the
 * bound every new value counts as unsafe. Epoch times are only exempt from the
 * payment-card rule.
 */
export function createNumberCheck(
  isTextSafe: (text: string) => boolean,
  isTransportSafeIgnoringCards: (text: string) => boolean,
): (value: number) => boolean {
  const seen = new Map<number, boolean>();
  return (value) => {
    const known = seen.get(value);
    if (known !== undefined) return known;
    if (seen.size >= MAX_DISTINCT_NUMBERS) return false;
    const text = String(value);
    const safe = isTextSafe(text) || (EPOCH_NUMBER.test(text) && isTransportSafeIgnoringCards(text));
    seen.set(value, safe);
    return safe;
  };
}

/** Includes `metadata`, which the general content check skips because of timestamps. */
export function areNumbersSafe(value: unknown, checks: Pick<AttachmentChecks, "isNumberSafe">, depth = 0): boolean {
  if (typeof value === "number") return checks.isNumberSafe(value);
  if (value === null || typeof value !== "object") return true;
  return depth < MAX_DEPTH && Object.values(value).every((item) => areNumbersSafe(item, checks, depth + 1));
}

/** Null when the value may cross verbatim. */
function refusePayload(key: string, value: string, checks: AttachmentChecks): AttachmentRefusalCode | null {
  if (/^data:/i.test(value)) {
    const comma = value.indexOf(",");
    if (comma < 0) return "attachment-payload";
    const header = value.slice(0, comma);
    if (!/;base64$/i.test(header) || !isDataUrlPayload(value.slice(comma + 1))) return "attachment-payload";
    for (const spelling of spellings(header)) if (!checks.isTransportSafe(spelling)) return "attachment-field";
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return isLinkSafe(value, checks) ? null : "attachment-url";
  if (DATA_KEYS.has(key)) return isBase64Text(value) ? null : "attachment-payload";
  if (MEDIA_MAGIC.test(value) && isBase64Text(value)) return null;
  return isLinkSafe(value, checks) ? null : "attachment-url";
}

/**
 * Classifies one attachment part. Nothing is masked or issued here, so a
 * caller can refuse before any mapping exists. Returns the refusal code when
 * a field that cannot be masked is sensitive or is not recognisable as a
 * payload, or when the part carries no payload at all.
 */
export function inspectAttachment(
  part: Record<string, unknown>,
  checks: AttachmentChecks,
): InspectedAttachment | AttachmentRefusalCode {
  const opaque: AttachmentSlot[] = [];
  const names: Array<{ slot: AttachmentSlot; stem: string; extension: string }> = [];
  let payloads = 0;

  const visit = (record: Record<string, unknown>, path: AttachmentSlot): AttachmentRefusalCode | null => {
    if (path.length > MAX_DEPTH) return "attachment-field";
    for (const key of Object.keys(record)) {
      const value = record[key];
      const slot = [...path, key];
      if (typeof value === "string") {
        if (value === "") continue;
        if (DATA_KEYS.has(key) || LINK_KEYS.has(key)) {
          // An inline text document is content, not bytes.
          if (record.type === "text") return "attachment-payload";
          const refused = refusePayload(key, value, checks);
          if (refused !== null) return refused;
          opaque.push(slot);
          payloads++;
        } else if (PROTOCOL_KEYS.has(key) || (key === "id" && record.type === "ref")) {
          if (!checks.isTransportSafe(value)) return "attachment-field";
          opaque.push(slot);
          if (key === "file_id" || key === "id") payloads++;
        } else if (NAME_KEYS.has(key)) {
          const extension = KEPT_EXTENSION.exec(value)?.[0] ?? "";
          const stem = value.slice(0, value.length - extension.length);
          if (isEverydayName(value, stem, checks)) {
            // A clean name needs no protection from the masker.
            if (!checks.isTextSafe(value)) opaque.push(slot);
          } else if (extension !== "" && stem !== "" && !checks.isTextSafe(stem)) {
            names.push({ slot, stem, extension });
          }
        }
        continue;
      }
      if ((DATA_KEYS.has(key) || LINK_KEYS.has(key)) && isByteValue(value)) {
        opaque.push(slot);
        payloads++;
      } else if (CONTAINER_KEYS.has(key) && isRecord(value)) {
        const refused = visit(value, slot);
        if (refused !== null) return refused;
      } else if (!areNumbersSafe(value, checks, path.length)) {
        return "attachment-field";
      }
    }
    return null;
  };

  const refused = visit(part, []);
  if (refused !== null) return refused;
  // A field name on the way to a slot that would itself be masked makes the
  // slot unreachable afterwards. Refuse now, before anything is issued.
  const slotKeys = new Set([...opaque, ...names.map((name) => name.slot)].flat());
  for (const key of slotKeys) if (!checks.isTextSafe(key)) return "attachment-field";
  return payloads > 0 ? { part, opaque, names } : "attachment-payload";
}
