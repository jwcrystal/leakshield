/**
 * What the proxy and the PreToolUse hook share (ADR-0005): the route, the file
 * through which the proxy hands its per-start key to the hook, and the sealing
 * of what they send each other. Node built-ins only, because the hook starts
 * once for every tool call.
 *
 * The key itself is never sent. A proxy that dies leaves its key file behind,
 * and another program can then take the port: it must not learn the key or the
 * call, nor answer for the proxy. Programs running as the same user can read
 * the file and are not kept out.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const LOCAL_PATH_PREFIX = "/__leakshield/";
export const TOOL_RESTORE_PATH = `${LOCAL_PATH_PREFIX}tool-restore`;

/** Session ids the proxy accepts, in the Messages header and here. */
export const SESSION_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/;

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** What sealing adds to the length of a text. */
export const SEAL_BYTES = NONCE_BYTES + TAG_BYTES;
export const REQUEST_CONTEXT = "leakshield tool-restore request v1";

const KEY_SHAPE = /^[0-9a-f]{64}$/;

export function defaultKeyDir(): string {
  return path.join(homedir(), ".leakshield");
}

/** One file per port, so proxies on different ports do not replace each other's key. */
export function keyFilePath(keyDir: string, port: number): string {
  return path.join(keyDir, `claude-code-proxy-${port}.key`);
}

export function createKey(): string {
  return randomBytes(32).toString("hex");
}

/** Written beside the target and renamed, so an existing file's mode or symlink is never reused. */
export function writeKey(file: string, key: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temporary, key, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The key, or null when there is no usable one. */
export function readKey(file: string): string | null {
  try {
    const key = readFileSync(file, "utf8");
    return KEY_SHAPE.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** Removes the file only while it still holds this proxy's key. */
export function removeKey(file: string, key: string): void {
  if (readKey(file) === key) rmSync(file, { force: true });
}

/** Ties an answer to the one sealed request it answers. */
export function responseContext(sealedRequest: Uint8Array): string {
  return `leakshield tool-restore response v1 ${createHash("sha256").update(sealedRequest).digest("hex")}`;
}

/** AES-256-GCM as nonce, ciphertext, tag. The context is authenticated, not sent. */
export function seal(key: string, context: string, text: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, "utf8"));
  return Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
}

/** The text, or null unless it was sealed with this key for this context. */
export function open(key: string, context: string, sealed: Uint8Array): string | null {
  if (sealed.byteLength < SEAL_BYTES) return null;
  try {
    const end = sealed.byteLength - TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(sealed.subarray(end));
    return Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES, end)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
