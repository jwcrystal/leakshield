import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import * as yaml from "js-yaml";
import { z } from "zod";
import { loadExactValueDetector } from "../scanner/exact-values.js";
import { parseCidr } from "../scanner/cidr.js";
import { BUILTIN_RULE_IDS } from "../rules/builtin.js";
import { customRulePattern } from "../rules/dynamic.js";
import { plainObject } from "./plain-object.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_OPERATION_UNITS,
  MAX_MAX_BODY_BYTES,
  MAX_MAX_OPERATION_UNITS,
  MIN_MAX_BODY_BYTES,
  MIN_MAX_OPERATION_UNITS,
  type GuardConfig,
} from "../types.js";

const MAX_DYNAMIC_RULE_LENGTH = 200;
const MAX_PRIVATE_DOMAIN_LENGTH = 255;
const MAX_ENV_FILE_PATH_LENGTH = 4096;
const MAX_ALLOW_ENTRY_LENGTH = 200;
const MAX_RULE_ALLOW_ENTRIES = 32;
const MAX_GLOBAL_ALLOW_ENTRIES = 64;
const MAX_RULE_PATH_ENTRIES = 16;
const MAX_RULE_PATH_LENGTH = 512;
const MAX_NDA_KEYWORDS = 4096;
const MAX_PRIVATE_DOMAINS = 4096;
const MAX_CUSTOM_RULES = 1024;
// `g` is always added by the scanner; the rest is the documented subset.
const CUSTOM_FLAG_CHARS = /^[gimsuy]*$/;

const AllowEntry = z.string().min(1).max(MAX_ALLOW_ENTRY_LENGTH);

const CustomRuleSchema = z.object({
  description: z.string().min(1).max(MAX_DYNAMIC_RULE_LENGTH),
  pattern: z.string().min(1).max(MAX_DYNAMIC_RULE_LENGTH),
  severity: z.enum(["HIGH", "MEDIUM", "LOW"]).default("HIGH"),
  flags: z
    .string()
    .max(6)
    .regex(CUSTOM_FLAG_CHARS, "flags must be a subset of gimsuy; g is always implied")
    .optional(),
  word_boundary: z.boolean().optional(),
  allow: z.array(AllowEntry).max(MAX_RULE_ALLOW_ENTRIES).optional(),
  path: z.array(z.string().min(1).max(MAX_RULE_PATH_LENGTH)).max(MAX_RULE_PATH_ENTRIES).optional(),
});

type EncodingDepth = 0 | 1 | 2;
/**
 * Resolve the deprecated boolean and the depth into one value. Depth 2 is one
 * nested layer; the two inputs may not disagree.
 */
function resolveEncodingDepth(settings: {
  encoding_detection?: boolean;
  encoding_depth?: number;
}): { depth?: EncodingDepth; error?: string } {
  const legacy = settings.encoding_detection;
  const explicit = settings.encoding_depth;
  if (explicit !== undefined) {
    if (legacy === true && explicit === 0) {
      return { error: "encoding_detection: true conflicts with encoding_depth: 0" };
    }
    if (legacy === false && explicit >= 1) {
      return { error: "encoding_detection: false conflicts with encoding_depth >= 1" };
    }
    return { depth: explicit as EncodingDepth };
  }
  return { depth: legacy === true ? 1 : 0 };
}

/**
 * Hosts and the --enable-encoding-detection flag force encoding detection on.
 * A future deeper level is kept, never downgraded.
 */
export function withEncodingDetection(config: GuardConfig): GuardConfig {
  const depth = config.settings.encoding_depth;
  return {
    ...config,
    settings: { ...config.settings, encoding_depth: depth >= 1 ? depth : 1 },
  };
}

export interface EncodingDepthSummary {
  /** Effective depth for a host that forces detection on (at least 1). */
  depth: 0 | 1 | 2;
  /** The file still writes the deprecated settings.encoding_detection key. */
  deprecated: boolean;
}

/**
 * True when the YAML at `configPath` still sets the deprecated
 * settings.encoding_detection key. The resolved config cannot tell: the schema
 * drops the alias after resolving it, so doctor reads the file again. A read or
 * parse error means "not observed", never a failed doctor check.
 */
export function usesDeprecatedEncodingDetection(configPath?: string): boolean {
  if (configPath === undefined) return false;
  try {
    const raw = yaml.load(fs.readFileSync(configPath, "utf-8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    const settings = (raw as { settings?: unknown }).settings;
    return (
      typeof settings === "object" &&
      settings !== null &&
      !Array.isArray(settings) &&
      Object.prototype.hasOwnProperty.call(settings, "encoding_detection")
    );
  } catch {
    return false;
  }
}

/** What a host doctor should show: the depth it actually runs, not the raw setting. */
export function encodingDepthSummary(config: GuardConfig, configPath?: string): EncodingDepthSummary {
  const depth = config.settings?.encoding_depth ?? 0;
  return {
    depth: depth >= 1 ? depth : 1,
    deprecated: usesDeprecatedEncodingDetection(configPath),
  };
}

export const GuardConfigSchema = plainObject(z.object({
  nda_keywords: z.array(z.string().min(1).max(MAX_DYNAMIC_RULE_LENGTH)).max(MAX_NDA_KEYWORDS).default(["CONFIDENTIAL", "INTERNAL ONLY", "DO NOT SHARE", "NDA"]),
  private_domains: z.array(z.string().min(1).max(MAX_PRIVATE_DOMAIN_LENGTH)).max(MAX_PRIVATE_DOMAINS).default([]),
  custom_rules: z.array(CustomRuleSchema).max(MAX_CUSTOM_RULES).nullable().default([]).transform((v) => v ?? []),
  settings: plainObject(z.object({
    max_chars: z.number().int().positive().default(200000),
    max_body_bytes: z.number().int().min(MIN_MAX_BODY_BYTES).max(MAX_MAX_BODY_BYTES).default(DEFAULT_MAX_BODY_BYTES),
    max_operation_units: z.number().int().min(MIN_MAX_OPERATION_UNITS).max(MAX_MAX_OPERATION_UNITS).default(DEFAULT_MAX_OPERATION_UNITS),
    show_line_numbers: z.boolean().default(true),
    preview_length: z.number().int().positive().default(60),
    /** Deprecated: use encoding_depth. true -> 1, false -> 0 when depth is unset. */
    encoding_detection: z.boolean().optional(),
    encoding_depth: z.number().int().min(0).max(2).optional(),
    env_files: z.array(z.string().min(1).max(MAX_ENV_FILE_PATH_LENGTH)).max(16).default([]),
    rule_overrides: z.record(z.string().min(1), z.boolean()).default({}),
    private_cidrs: z.array(z.string().min(1).max(64)).max(64).default([]),
    allowlist: z.array(AllowEntry).max(MAX_GLOBAL_ALLOW_ENTRIES).default([]),
  })).prefault({}),
})).superRefine((config, ctx) => {
  const depth = resolveEncodingDepth(config.settings);
  if (depth.error !== undefined) {
    ctx.addIssue({ code: "custom", path: ["settings"], message: depth.error });
  }
  // Unknown rule ids in `rule_overrides` fail the parse (fail-closed): a typo
  // must never silently leave a rule in the wrong state.
  const overrides = config.settings.rule_overrides ?? {};
  for (const id of Object.keys(overrides)) {
    if (!BUILTIN_RULE_IDS.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: ["settings", "rule_overrides", id],
        message: `unknown builtin rule id "${id}" (see src/rules/builtin.ts BUILTIN_RULE_IDS)`,
      });
    }
  }
  // A private network list that does not parse fails the load: a typo would
  // otherwise narrow the rule to nothing while it still reported "enabled".
  (config.settings.private_cidrs ?? []).forEach((entry, index) => {
    if (parseCidr(entry) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["settings", "private_cidrs", index],
        message: `private_cidrs[${index}] is not a valid IPv4 CIDR (expected a.b.c.d/prefix)`,
      });
    }
  });
  // A custom rule whose final pattern (flags and word boundaries included) does
  // not compile fails the parse too: the scanner would otherwise drop it and
  // report clean text as safe.
  config.custom_rules.forEach((rule, index) => {
    try {
      customRulePattern(rule);
    } catch (error) {
      // V8 messages embed the pattern ("Invalid regular expression: /…/gi:
      // reason"); keep only the reason, since a pattern may itself be a
      // literal the rule exists to protect.
      const message = (error as Error).message;
      const reason = message.includes(": ") ? message.split(": ").pop() : message;
      ctx.addIssue({
        code: "custom",
        path: ["custom_rules", index, "pattern"],
        message: `custom_rules[${index}] "${rule.description}": pattern does not compile (${reason})`,
      });
    }
  });
}).transform((config) => {
  const { encoding_detection: _deprecated, ...settings } = config.settings;
  // superRefine rejected every input that cannot resolve.
  return {
    ...config,
    settings: { ...settings, encoding_depth: resolveEncodingDepth(config.settings).depth ?? 0 },
  };
});

function finalizeConfig(config: GuardConfig, workspaceRoot: string): GuardConfig {
  return {
    ...config,
    exact_value_detector: loadExactValueDetector(config.settings.env_files ?? [], workspaceRoot),
  };
}

/** The per-project hidden-directory config path the loader prefers. */
export function projectConfigPath(workspaceRoot = process.cwd()): string {
  return path.resolve(workspaceRoot, ".leakshield/guard.config.yaml");
}

/**
 * The per-project `config/` path the loader still reads for compatibility.
 * It is a generic name in a generic directory: an unrelated project's file of
 * the same name would parse as a valid guard config (unknown keys are
 * stripped) and shadow `~/.leakshield/guard.config.yaml` with the defaults.
 */
export function legacyProjectConfigPath(workspaceRoot = process.cwd()): string {
  return path.resolve(workspaceRoot, "config/guard.config.yaml");
}

/**
 * Resolves the guard config path exactly like `loadConfig` does: the override
 * when it exists, otherwise the first default candidate that exists. Returns
 * undefined when no config file is present (defaults apply). Candidates are
 * resolved against `workspaceRoot`, never the process cwd, so a host started
 * from another directory still reads the project it is serving.
 */
export function findConfigPath(
  overridePath?: string,
  workspaceRoot = process.cwd(),
): string | undefined {
  const configPaths = overridePath
    ? [overridePath]
    : [
        projectConfigPath(workspaceRoot),
        legacyProjectConfigPath(workspaceRoot),
        path.join(os.homedir(), ".leakshield/guard.config.yaml"),
      ];

  for (const p of configPaths) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export interface LoadedGuardConfig {
  config: GuardConfig;
  /**
   * sha256 of the exact bytes `config` was parsed from, or "absent" when no
   * configuration file exists (defaults apply). Consumers that authorize from
   * this config can compare the fingerprint on later reads.
   */
  fingerprint: string;
  configPath: string | undefined;
}

/**
 * Loads the guard config and, from the very same read, the fingerprint of the
 * bytes it was parsed from. The allowlist inside `config` and `fingerprint`
 * are therefore guaranteed to describe one configuration state — an edit
 * between a config load and a separate fingerprint read could otherwise
 * authorize against content that never existed at a single point in time.
 */
export function loadConfigWithFingerprint(
  overridePath?: string,
  workspaceRoot = process.cwd(),
): LoadedGuardConfig {
  // An explicit path (OpenCode configPath, pi LEAKSHIELD_CONFIG, proxy --config)
  // that does not exist fails the load. Falling back to the built-in defaults
  // would silently drop the user's keywords, domains, rules and env_files.
  // Hosts fail closed on this error; only the doctor and terminal output show
  // the path.
  if (overridePath && !fs.existsSync(overridePath)) {
    throw new Error(`guard config file not found: ${overridePath}`);
  }
  const configPath = findConfigPath(overridePath, workspaceRoot);
  if (!configPath) {
    return {
      config: finalizeConfig(GuardConfigSchema.parse({}), workspaceRoot),
      fingerprint: "absent",
      configPath,
    };
  }
  const raw = fs.readFileSync(configPath, "utf-8");
  return {
    config: finalizeConfig(GuardConfigSchema.parse(yaml.load(raw)), workspaceRoot),
    fingerprint: createHash("sha256").update(raw).digest("hex"),
    configPath,
  };
}

export function loadConfig(overridePath?: string, workspaceRoot = process.cwd()): GuardConfig {
  return loadConfigWithFingerprint(overridePath, workspaceRoot).config;
}
