import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Version printed by `leakshield --version`. Both `src/cli.ts` and the built
 * `dist/cli.js` sit one directory below the package root, so the same relative
 * URL works in a checkout and in the installed npm package. A standalone Bun
 * binary has no package.json next to it; npm's env fallback covers the case
 * where the CLI was launched through an npm script.
 */
export function packageVersion(): string {
  try {
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
  } catch {
    // Fall through to the env fallback.
  }
  return process.env.npm_package_version ?? "unknown";
}
