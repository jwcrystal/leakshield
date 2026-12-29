/**
 * What the proxy and the PreToolUse hook share (ADR-0005): the route and the
 * file through which the proxy hands its per-start token to the hook. Node
 * built-ins only, because the hook starts once for every tool call.
 *
 * The token keeps other users and web pages out. It does not keep out programs
 * running as the same user, who can read the file.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const LOCAL_PATH_PREFIX = "/__leakshield/";
export const TOOL_RESTORE_PATH = `${LOCAL_PATH_PREFIX}tool-restore`;

const TOKEN_SHAPE = /^[0-9a-f]{64}$/;

export function defaultTokenDir(): string {
  return path.join(homedir(), ".leakshield");
}

/** One file per port, so proxies on different ports do not replace each other's token. */
export function tokenFilePath(tokenDir: string, port: number): string {
  return path.join(tokenDir, `claude-code-proxy-${port}.token`);
}

export function createToken(): string {
  return randomBytes(32).toString("hex");
}

/** Written beside the target and renamed, so an existing file's mode or symlink is never reused. */
export function writeToken(file: string, token: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temporary, token, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The token, or null when there is no usable one. */
export function readToken(file: string): string | null {
  try {
    const token = readFileSync(file, "utf8");
    return TOKEN_SHAPE.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** Removes the file only while it still holds this proxy's token. */
export function removeToken(file: string, token: string): void {
  if (readToken(file) === token) rmSync(file, { force: true });
}
