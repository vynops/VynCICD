// Edge-safe: imported by middleware, so no Node built-ins here.

export const PUBLIC_DEV_SESSION_SECRET = 'vyncicd-dev-fallback-change-in-production'
const MIN_SECRET_LENGTH = 32

export class MissingSecretError extends Error {}

/** Session signing secret. Development falls back to a public value; production refuses to run without one. */
export function sessionSecret(): string {
  const configured = process.env.VYNCICD_SECRET
  if (configured) return configured
  if (process.env.NODE_ENV === 'production') {
    throw new MissingSecretError('VYNCICD_SECRET is not set; sessions cannot be signed or verified.')
  }
  return PUBLIC_DEV_SESSION_SECRET
}

/** Runner token. An explicitly empty RUNNER_SECRET disables runner access rather than falling back. */
export function runnerSecret(): string {
  return process.env.RUNNER_SECRET ?? process.env.VYNCICD_SECRET ?? ''
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  let diff = left.length ^ right.length
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  return diff === 0
}

export function runnerTokenValid(token: string | null | undefined): boolean {
  const secret = runnerSecret()
  return Boolean(secret && token) && constantTimeEqual(token!, secret)
}

/** Weaknesses in the configured secrets, without revealing their values. */
export function secretWarnings(): string[] {
  const warnings: string[] = []
  const session = process.env.VYNCICD_SECRET
  if (!session) warnings.push('VYNCICD_SECRET is not set.')
  else if (session === PUBLIC_DEV_SESSION_SECRET) warnings.push('VYNCICD_SECRET is the public development value; anyone can forge sessions. Rotate it.')
  else if (session.length < MIN_SECRET_LENGTH) warnings.push(`VYNCICD_SECRET is shorter than ${MIN_SECRET_LENGTH} characters.`)
  if (process.env.RUNNER_SECRET === undefined) warnings.push('RUNNER_SECRET is not set; the runner token reuses the session secret.')
  else if (process.env.RUNNER_SECRET && process.env.RUNNER_SECRET === session) warnings.push('RUNNER_SECRET equals VYNCICD_SECRET.')
  return warnings
}
