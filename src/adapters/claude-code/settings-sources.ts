/**
 * Where Claude Code finds settings on this machine, and which policy sources
 * exist that the doctor cannot read.
 * See https://code.claude.com/docs/en/managed-settings and /settings.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function managedDir(): string {
  return process.platform === "darwin" ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32" ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code";
}

/** Policy files in the order Claude Code merges them. */
export function managedSettingsFiles(dir = managedDir()): string[] {
  const dropIns = path.join(dir, "managed-settings.d");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dropIns).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort();
  } catch { /* absent, or reported by hiddenPolicySources */ }
  return [path.join(dir, "managed-settings.json"), ...names.map((name) => path.join(dropIns, name))];
}

/** False only when the path is known not to exist. */
function mayExist(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function unreadable(file: string): boolean {
  if (!mayExist(file)) return false;
  try {
    if (fs.statSync(file).isDirectory()) fs.readdirSync(file);
    else fs.readFileSync(file);
    return false;
  } catch {
    return true;
  }
}

/** Registry policy, or a registry that cannot be asked. */
function registryPolicy(reg: string): string[] {
  return ["HKLM", "HKCU"].flatMap((hive) => {
    // Listing the parent tells "no such key" from a failure in any language.
    const result = spawnSync(reg, ["query", `${hive}\\SOFTWARE\\Policies`], { encoding: "utf8", timeout: 4000 });
    const absent = result.status === 0 && !/\\ClaudeCode\s*$/im.test(result.stdout);
    return absent ? [] : [`${hive}\\SOFTWARE\\Policies\\ClaudeCode`];
  });
}

/** Policy that is or may be in force and whose content the doctor cannot read. */
export function hiddenPolicySources(configDir: string, dir = managedDir()): string[] {
  const found = [path.join(dir, "managed-settings.d"), ...managedSettingsFiles(dir)].filter(unreadable);
  const presence = [path.join(configDir, "remote-settings.json")];
  if (process.platform === "darwin") {
    const preferences = "/Library/Managed Preferences";
    presence.push(
      path.join(preferences, "com.anthropic.claudecode.plist"),
      path.join(preferences, os.userInfo().username, "com.anthropic.claudecode.plist"),
    );
  }
  if (process.platform === "win32") found.push(...registryPolicy("reg"));
  // WSL can inherit the policy of the Windows side.
  if (process.platform === "linux" && /microsoft/i.test(os.release())) {
    presence.push("/mnt/c/Program Files/ClaudeCode");
    found.push(...registryPolicy("/mnt/c/Windows/System32/reg.exe"));
  }
  return [...found, ...presence.filter(mayExist)];
}

/** The main checkout that a `.git` file or directory belongs to, or null. */
function mainCheckout(root: string): string | null {
  const git = path.join(root, ".git");
  if (fs.statSync(git).isDirectory()) return root;
  const target = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(git, "utf8"))?.[1];
  if (target === undefined) return null;
  const gitDir = path.resolve(root, target);
  const commonFile = path.join(gitDir, "commondir");
  // A submodule has no commondir and is its own root.
  if (!fs.existsSync(commonFile)) return root;
  const common = path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim());
  return path.basename(common) === ".git" ? path.dirname(common) : root;
}

/**
 * The directory whose `.claude/settings.local.json` Claude Code reads for
 * `cwd`: the repository root, or the main checkout for a worktree. It stays
 * `cwd` on Windows, outside a repository, when the root is the home directory,
 * and when another user owns the root, its `.git` or its `.claude`.
 */
export function localSettingsDir(cwd: string, home: string): string {
  if (process.platform === "win32") return cwd;
  try {
    let root = path.resolve(cwd);
    while (!fs.existsSync(path.join(root, ".git"))) {
      const parent = path.dirname(root);
      if (parent === root) return cwd;
      root = parent;
    }
    const main = mainCheckout(root);
    if (main === null || main === path.resolve(home)) return cwd;
    const uid = process.getuid?.();
    const own = (file: string) => !fs.existsSync(file) || fs.statSync(file).uid === uid;
    return [main, path.join(main, ".git"), path.join(main, ".claude")].every(own) ? main : cwd;
  } catch {
    return cwd;
  }
}
