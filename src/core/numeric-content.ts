export type NumericVisitor = (value: number) => void;

const PROTOCOL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "time",
  "created",
  "completed",
  "timestamp",
  "tokens",
  "usage",
  "cost",
  "metadata",
  "providerMetadata",
  "snapshot",
]);

const CONTENT_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "content",
  "parts",
  "summary",
  "output",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Visits every numeric value in a JSON-like tree. */
export function walkNumbers(value: unknown, visit: NumericVisitor): void {
  if (typeof value === "number") {
    visit(value);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkNumbers(item, visit);
    return;
  }
  for (const item of Object.values(value as Record<string, unknown>)) walkNumbers(item, visit);
}

/**
 * Visits numbers at content positions only: message/content parts and their
 * tool arguments/results. Protocol metadata keys (timestamps, counters,
 * options, schemas, provider metadata) are skipped at part/message boundaries;
 * once inside a content payload every nested number is visited, including
 * keys that share a metadata name.
 */
export function walkContentNumbers(value: unknown, visit: NumericVisitor): void {
  if (typeof value === "number") {
    visit(value);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) walkContentNumbers(item, visit);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PROTOCOL_METADATA_KEYS.has(key)) continue;
    if (key === "state" && isRecord(item)) {
      for (const [stateKey, stateValue] of Object.entries(item)) {
        if (PROTOCOL_METADATA_KEYS.has(stateKey) || stateKey === "status") continue;
        if (CONTENT_CONTAINER_KEYS.has(stateKey) && Array.isArray(stateValue)) {
          walkContentNumbers(stateValue, visit);
        } else {
          walkNumbers(stateValue, visit);
        }
      }
      continue;
    }
    if (CONTENT_CONTAINER_KEYS.has(key) && Array.isArray(item)) {
      walkContentNumbers(item, visit);
      continue;
    }
    walkNumbers(item, visit);
  }
}
