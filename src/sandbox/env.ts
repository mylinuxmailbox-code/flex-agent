/**
 * Environment scrubbing shared by every place Flex spawns a process.
 *
 * Flex's own environment holds the user's API keys. A command the model chose
 * (or an MCP server a plugin declared) must not inherit them by default.
 */

/** Env var names that must never reach a command the model chose. */
export const SECRET_NAME_RE =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|SESSION|COOKIE|PRIVATE|CERT|DSN|^PAT$|^GH_|^GITHUB_|^AWS_|^AZURE_|^GCP_|^GOOGLE_|^OPENAI_|^ANTHROPIC_|^CLAUDE_|^NPM_|^DOCKER_|^STRIPE_|^SLACK_|^SENDGRID_|^TWILIO_)/i

/** Copy of `source` without secret-shaped variables (undefined values dropped). */
export function scrubEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
  passthrough: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(passthrough)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (allow.has(key) || !SECRET_NAME_RE.test(key)) out[key] = value
  }
  return out
}
