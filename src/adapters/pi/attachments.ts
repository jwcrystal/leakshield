/**
 * Attachment policy for the pi extension.
 *
 * pi has no plugin-options channel, so the policy is an environment variable,
 * like the persistence settings. The default matches the other adapters:
 * block, because an attachment is binary content the masker cannot scan.
 * "allow" is an explicit opt-in that sends attachments unscanned.
 *
 * An invalid value refuses to load the extension instead of silently running
 * with a policy the user did not ask for.
 */
export const PI_ATTACHMENTS_ENV = "LEAKSHIELD_PI_ATTACHMENTS";

export type PiAttachmentsPolicy = "block" | "allow";

export function piAttachmentsPolicy(
  env: Readonly<Record<string, string | undefined>>,
): PiAttachmentsPolicy {
  const raw = env[PI_ATTACHMENTS_ENV];
  if (raw === undefined) return "block";
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return "block";
  if (value === "block" || value === "allow") return value;
  throw new Error(`LeakShield: ${PI_ATTACHMENTS_ENV} must be "block" or "allow"`);
}
