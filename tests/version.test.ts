import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { packageVersion } from "../src/version.js";

describe("packageVersion", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version: string };
    expect(packageVersion()).toBe(pkg.version);
  });
});
