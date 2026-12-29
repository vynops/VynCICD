import { globMatch, matchesPatterns } from '@/lib/trigger-filters'
import { imageRegistry, imageRepository, severityRank, type VulnerabilitySummary } from '@/lib/supply-chain'
import type { VulnSeverity } from '@/lib/data-store'

// Policy-as-code for deploy stages: built-in declarative rules per environment plus an optional external
// Open Policy Agent. Evaluated server-side when a deploy stage asks to start (src/lib/policy-gate.ts).
// Pure apart from the injected fetch so tests can drive every branch.

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type Weekday = typeof WEEKDAYS[number]
export const MAX_SEVERITIES = ['none', 'low', 'medium', 'high', 'critical'] as const
export type MaxSeverity = typeof MAX_SEVERITIES[number]

export interface DeployWindow {
  days: Weekday[]
  start: string   // HH:MM in the settings timezone
  end: string     // HH:MM, exclusive; an end before the start wraps past midnight
}

export interface EnvironmentPolicy {
  requireSignedImages?: boolean
  requireProvenance?: boolean
  requireSbom?: boolean
  maxSeverity?: MaxSeverity
  allowedRegistries?: string[]
  allowedBranches?: string[]
  deployWindows?: DeployWindow[]
}

export interface OpaConfig {
  url: string
  packagePath: string   // e.g. vyncicd/deploy → POST <url>/v1/data/vyncicd/deploy
  timeoutMs: number
}

export interface PolicyConfig {
  environments: Record<string, EnvironmentPolicy>
  opa?: OpaConfig
  updatedAt?: string
  updatedBy?: string
}

export interface PolicyImage {
  image: string
  registry: string
  digest?: string
  recorded: boolean
  signed: boolean
  provenance: boolean
  sbom: boolean
  keyIds: string[]
}

export interface PolicyInput {
  run: {
    id: string; pipelineId: string; pipelineName: string; repoFullName: string; branch: string; commit: string
    trigger: string; untrusted: boolean; promotion?: { kind: string; sourceDeploymentId: string; sourceEnvironment: string; requestedBy: string }
  }
  stage: { name: string; type: string; deployTool: string }
  environment: { name: string; type?: string; protected: boolean; requiresApproval: boolean; requireSignedImages: boolean; requireProvenance: boolean }
  pipeline: { id: string; name: string; definitionSource?: string } | null
  images: PolicyImage[]
  scans: VulnerabilitySummary
  trigger: string
  user: string
  approval: { status: string; decidedBy?: string; decidedAt?: string } | null
  time: string
  timezone: string
}

export interface PolicyDecision {
  allowed: boolean
  reasons: string[]
  sources: string[]   // which evaluators ran: rules, opa
}

const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const REGISTRY_RE = /^[A-Za-z0-9][A-Za-z0-9.\-_:/*]{0,199}$/
const BRANCH_RE = /^!?[A-Za-z0-9._\-/*{},?]{1,200}$/
const PACKAGE_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:[./][A-Za-z_][A-Za-z0-9_]*)*$/

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

/** Weekday and minute-of-day of `date` in `timezone` (falls back to UTC for unknown zones). */
export function localTime(date: Date, timezone: string): { day: Weekday; minute: number; zone: string } {
  let zone = timezone || 'UTC'
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  } catch {
    zone = 'UTC'
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  }
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  const day = get('weekday').slice(0, 3).toLowerCase() as Weekday
  return { day, minute: Number(get('hour')) * 60 + Number(get('minute')), zone }
}

export function inDeployWindow(windows: DeployWindow[], date: Date, timezone: string): boolean {
  if (!windows.length) return true
  const { day, minute } = localTime(date, timezone)
  const previous = WEEKDAYS[(WEEKDAYS.indexOf(day) + 6) % 7]
  return windows.some(w => {
    const start = minutes(w.start)
    const end = minutes(w.end)
    if (start === end) return w.days.includes(day)
    if (start < end) return w.days.includes(day) && minute >= start && minute < end
    return (w.days.includes(day) && minute >= start) || (w.days.includes(previous) && minute < end)
  })
}

export function describeWindows(windows: DeployWindow[]): string {
  return windows.map(w => `${w.days.join(',')} ${w.start}-${w.end}`).join('; ')
}

/** Parse deploy windows written one per line as `mon-fri 09:00-17:00` or `sat,sun 10:00-12:00`. */
export function parseWindowsText(text: string): { value: DeployWindow[] } | { error: string } {
  const value: DeployWindow[] = []
  for (const raw of text.split('\n').map(l => l.trim()).filter(Boolean)) {
    const m = raw.toLowerCase().match(/^([a-z,\-\s]+?)\s+(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/)
    if (!m || !TIME_RE.test(m[2]) || !TIME_RE.test(m[3])) return { error: `Invalid deploy window "${raw}" (use e.g. "mon-fri 09:00-17:00").` }
    const days = new Set<Weekday>()
    for (const part of m[1].split(',').map(p => p.trim()).filter(Boolean)) {
      const [from, to] = part.split('-').map(p => p.trim().slice(0, 3) as Weekday)
      const a = WEEKDAYS.indexOf(from)
      const b = to === undefined ? a : WEEKDAYS.indexOf(to)
      if (a < 0 || b < 0) return { error: `Invalid day in deploy window "${raw}".` }
      for (let i = a; ; i = (i + 1) % 7) { days.add(WEEKDAYS[i]); if (i === b) break }
    }
    value.push({ days: WEEKDAYS.filter(d => days.has(d)), start: m[2], end: m[3] })
  }
  return { value }
}

export function registryAllowed(image: string, allowed: string[]): boolean {
  const repo = imageRepository(image).toLowerCase()
  const registry = imageRegistry(image).toLowerCase()
  return allowed.some(raw => {
    const entry = raw.trim().toLowerCase().replace(/\/+$/, '')
    if (!entry) return false
    if (entry.includes('*')) return globMatch(repo, entry)
    return registry === entry || repo === entry || repo.startsWith(`${entry}/`)
  })
}

function allowedRank(max: MaxSeverity): number {
  return max === 'none' ? severityRank('informational') : severityRank(max as VulnSeverity)
}

/** Effective built-in rules: the policy plus the environment's verify-before-deploy flags. */
export function effectiveRules(policy: EnvironmentPolicy | undefined, env: PolicyInput['environment']): EnvironmentPolicy {
  return {
    ...(policy ?? {}),
    requireSignedImages: policy?.requireSignedImages === true || env.requireSignedImages,
    requireProvenance: policy?.requireProvenance === true || env.requireProvenance,
  }
}

/** Reasons the built-in rules deny the deploy (empty = allowed). */
export function evaluateRules(rules: EnvironmentPolicy, input: PolicyInput, now = new Date(input.time)): string[] {
  const reasons: string[] = []
  const env = input.environment.name
  const digests = input.images.filter(i => i.digest)
  const requireFact = (flag: boolean | undefined, fact: 'signed' | 'provenance' | 'sbom', what: string) => {
    if (!flag) return
    if (!digests.length) {
      reasons.push(`Environment "${env}" requires ${what}, but no image digests are known for this deploy (build with sign/provenance/sbom or promote a recorded deployment).`)
      return
    }
    for (const image of digests) if (!image[fact]) reasons.push(`Image ${image.image} has no ${what} (required by environment "${env}").`)
  }
  requireFact(rules.requireSignedImages, 'signed', 'signature')
  requireFact(rules.requireProvenance, 'provenance', 'provenance attestation')
  requireFact(rules.requireSbom, 'sbom', 'SBOM')

  if (rules.maxSeverity) {
    const s = input.scans
    if (!s.scans) reasons.push(`Environment "${env}" allows vulnerabilities up to "${rules.maxSeverity}", but no security scan exists for this run or commit.`)
    else if (severityRank(s.highest) > allowedRank(rules.maxSeverity)) {
      reasons.push(`Security scans found ${s.highest} findings (critical ${s.critical}, high ${s.high}, medium ${s.medium}, low ${s.low}); environment "${env}" allows up to "${rules.maxSeverity}".`)
    }
  }
  if (rules.allowedRegistries?.length) {
    for (const image of input.images) {
      if (!registryAllowed(image.image, rules.allowedRegistries)) {
        reasons.push(`Image ${image.image} is not from an allowed registry (${rules.allowedRegistries.join(', ')}).`)
      }
    }
  }
  if (rules.allowedBranches?.length && !matchesPatterns(input.run.branch, rules.allowedBranches)) {
    reasons.push(`Branch "${input.run.branch}" may not deploy to "${env}" (allowed: ${rules.allowedBranches.join(', ')}).`)
  }
  if (rules.deployWindows?.length && !inDeployWindow(rules.deployWindows, now, input.timezone)) {
    const { zone } = localTime(now, input.timezone)
    reasons.push(`Outside the deploy windows of "${env}" (${describeWindows(rules.deployWindows)}, ${zone}).`)
  }
  return reasons
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export function opaEndpoint(opa: OpaConfig): string {
  return `${opa.url.replace(/\/+$/, '')}/v1/data/${opa.packagePath.replace(/\./g, '/')}`
}

/**
 * Ask OPA for a decision: POST {input} to <url>/v1/data/<package>. Allowed only when the result is
 * `true` or has `allow: true` and no `deny` reasons. Errors and timeouts deny (fail closed).
 */
export async function queryOpa(opa: OpaConfig, input: PolicyInput, fetchImpl: FetchLike = fetch as unknown as FetchLike, token?: string): Promise<{ allow: boolean; reasons: string[] }> {
  const endpoint = opaEndpoint(opa)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opa.timeoutMs)
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ input }),
      signal: controller.signal,
    })
    if (!res.ok) return { allow: false, reasons: [`OPA policy check failed: HTTP ${res.status} from ${opa.packagePath}.`] }
    const body = await res.json() as { result?: unknown }
    const result = body?.result
    if (result === undefined) return { allow: false, reasons: [`OPA policy "${opa.packagePath}" is not defined (no result).`] }
    if (typeof result === 'boolean') return result ? { allow: true, reasons: [] } : { allow: false, reasons: [`OPA policy "${opa.packagePath}" denied the deploy.`] }
    const r = (result && typeof result === 'object' ? result : {}) as { allow?: unknown; deny?: unknown }
    const deny = (Array.isArray(r.deny) ? r.deny : r.deny && typeof r.deny === 'object' ? Object.keys(r.deny) : [])
      .map(d => (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 500))
    if (r.allow === true && !deny.length) return { allow: true, reasons: [] }
    return { allow: false, reasons: deny.length ? deny.map(d => `OPA: ${d}`) : [`OPA policy "${opa.packagePath}" did not allow the deploy.`] }
  } catch (error) {
    const aborted = controller.signal.aborted
    return { allow: false, reasons: [aborted
      ? `OPA policy check timed out after ${opa.timeoutMs} ms (fail closed).`
      : `OPA policy check failed: ${error instanceof Error ? error.message.slice(0, 200) : 'request error'} (fail closed).`] }
  } finally {
    clearTimeout(timer)
  }
}

function stringList(value: unknown, re: RegExp, label: string, max = 50): { value?: string[]; error?: string } {
  if (value === undefined || value === null) return {}
  const list = typeof value === 'string' ? value.split(/[\n,]/) : Array.isArray(value) ? value : null
  if (!list) return { error: `${label} must be a list.` }
  const items = list.map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
  if (list.some(v => typeof v !== 'string') || items.length > max || items.some(v => !re.test(v))) return { error: `${label} contains an invalid entry.` }
  return items.length ? { value: Array.from(new Set(items)) } : {}
}

export function validateEnvironmentPolicy(raw: unknown, label: string): { value: EnvironmentPolicy } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${label}: policy must be an object.` }
  const b = raw as Record<string, unknown>
  const value: EnvironmentPolicy = {}
  for (const key of ['requireSignedImages', 'requireProvenance', 'requireSbom'] as const) {
    if (b[key] === undefined) continue
    if (typeof b[key] !== 'boolean') return { error: `${label}: ${key} must be true or false.` }
    if (b[key]) value[key] = true
  }
  if (b.maxSeverity !== undefined && b.maxSeverity !== null && b.maxSeverity !== '') {
    if (!MAX_SEVERITIES.includes(b.maxSeverity as MaxSeverity)) return { error: `${label}: maxSeverity must be one of ${MAX_SEVERITIES.join(', ')}.` }
    value.maxSeverity = b.maxSeverity as MaxSeverity
  }
  const registries = stringList(b.allowedRegistries, REGISTRY_RE, `${label}: allowedRegistries`)
  if (registries.error) return { error: registries.error }
  if (registries.value) value.allowedRegistries = registries.value
  const branches = stringList(b.allowedBranches, BRANCH_RE, `${label}: allowedBranches`)
  if (branches.error) return { error: branches.error }
  if (branches.value) value.allowedBranches = branches.value
  if (b.deployWindows !== undefined && b.deployWindows !== null) {
    if (!Array.isArray(b.deployWindows) || b.deployWindows.length > 20) return { error: `${label}: deployWindows must be a list (max 20).` }
    const windows: DeployWindow[] = []
    for (const w of b.deployWindows as Record<string, unknown>[]) {
      const days = Array.isArray(w?.days) ? Array.from(new Set(w.days.map(d => String(d).toLowerCase().slice(0, 3)))) : []
      if (!days.length || days.some(d => !WEEKDAYS.includes(d as Weekday))) return { error: `${label}: each deploy window needs days (sun-sat).` }
      if (typeof w.start !== 'string' || !TIME_RE.test(w.start) || typeof w.end !== 'string' || !TIME_RE.test(w.end)) {
        return { error: `${label}: deploy window start and end must be HH:MM.` }
      }
      windows.push({ days: WEEKDAYS.filter(d => days.includes(d)), start: w.start, end: w.end })
    }
    if (windows.length) value.deployWindows = windows
  }
  return { value }
}

/** Validate an admin policy update. */
export function validatePolicyConfig(body: unknown): { value: Omit<PolicyConfig, 'updatedAt' | 'updatedBy'> } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid policy JSON.' }
  const b = body as Record<string, unknown>
  const environments: Record<string, EnvironmentPolicy> = {}
  if (b.environments !== undefined) {
    if (!b.environments || typeof b.environments !== 'object' || Array.isArray(b.environments)) return { error: 'environments must be an object keyed by environment name.' }
    for (const [name, raw] of Object.entries(b.environments as Record<string, unknown>)) {
      if (!ENV_NAME_RE.test(name)) return { error: `Invalid environment name "${name.slice(0, 64)}".` }
      const parsed = validateEnvironmentPolicy(raw, `Environment "${name}"`)
      if ('error' in parsed) return parsed
      if (Object.keys(parsed.value).length) environments[name] = parsed.value
    }
  }
  let opa: OpaConfig | undefined
  if (b.opa !== undefined && b.opa !== null) {
    const o = b.opa as Record<string, unknown>
    const url = typeof o.url === 'string' ? o.url.trim() : ''
    if (url) {
      let parsed: URL
      try { parsed = new URL(url) } catch { return { error: 'OPA URL is invalid.' } }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: 'OPA URL must use http or https.' }
      if (parsed.username || parsed.password) return { error: 'OPA URL must not contain credentials (set VYNCICD_OPA_TOKEN instead).' }
      const packagePath = typeof o.packagePath === 'string' && o.packagePath.trim() ? o.packagePath.trim() : 'vyncicd/deploy'
      if (!PACKAGE_RE.test(packagePath) || packagePath.length > 200) return { error: 'OPA package path must look like vyncicd/deploy.' }
      const timeoutMs = o.timeoutMs === undefined || o.timeoutMs === '' ? 3000 : Number(o.timeoutMs)
      if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) return { error: 'OPA timeout must be 100-30000 ms.' }
      opa = { url: url.replace(/\/+$/, ''), packagePath, timeoutMs }
    }
  }
  return { value: { environments, ...(opa ? { opa } : {}) } }
}
