import type { AnalysisSpec, BlueGreenSpec, CanarySpec, DeployStageFields, DeployStrategy } from '@/lib/data-store'

// Progressive delivery (blue-green / canary) and post-deploy analysis settings of a deploy stage.
// Mirrors the runner-side checks in src/agent/progressive-deploy.mjs.

export const DEPLOY_STRATEGIES: DeployStrategy[] = ['rolling', 'blue-green', 'canary']
export const STRATEGY_KEYS = ['strategy', 'blueGreen', 'canary', 'analysis'] as const
export const ANALYSIS_COMPARISONS = ['<', '<=', '>', '>=', '=='] as const

const NAME_WITH_ENV_RE = /^[a-z0-9{]([-a-z0-9{} ]{0,61}[a-z0-9}])?$/
const DURATION_RE = /^(\d{1,5})\s*(s|m|h)?$/
const MAX_DURATION_SECONDS = 3600
const MAX_STEPS = 10
const MAX_CANARY_WEIGHT = 90

/** Seconds of a duration (number of seconds or "90s" / "5m" / "1h"), or null when malformed. */
export function durationSeconds(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : null
  if (typeof value !== 'string') return null
  const m = value.trim().match(DURATION_RE)
  if (!m) return null
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function unknownKeys(obj: Record<string, unknown>, allowed: string[], label: string): string[] {
  return Object.keys(obj).filter(k => !allowed.includes(k)).map(k => `Unknown ${label} key "${k}". Allowed: ${allowed.join(', ')}.`)
}

function durationProblem(value: unknown, label: string, max = MAX_DURATION_SECONDS): string | null {
  if (value === undefined) return null
  const s = durationSeconds(value)
  return s === null || s > max ? `${label} must be a duration such as 30s, 5m or 1h (max ${max / 60}m).` : null
}

function nameProblem(value: unknown, label: string): string | null {
  if (value === undefined) return null
  return typeof value === 'string' && NAME_WITH_ENV_RE.test(value.trim()) ? null : `${label} must be a Kubernetes object name (lowercase letters, digits and "-").`
}

function httpUrlProblem(value: unknown, label: string): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || /[\s\0]/.test(value.trim())) return `${label} is required (a single http(s) URL).`
  return /^(https?:\/\/|\$\{[A-Za-z_][A-Za-z0-9_]*\})/.test(value.trim()) ? null : `${label} must start with http:// or https://.`
}

function intProblem(value: unknown, label: string, min: number, max: number): string | null {
  if (value === undefined) return null
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? null : `${label} must be a whole number from ${min} to ${max}.`
}

export function analysisProblems(analysis: unknown): string[] {
  if (analysis === undefined) return []
  if (!isPlainObject(analysis)) return ['Analysis must be a mapping.']
  const a = analysis as Record<string, unknown>
  const problems = unknownKeys(a, ['readinessTimeout', 'maxRestarts', 'http', 'prometheus'], 'analysis')
  const push = (p: string | null) => { if (p) problems.push(p) }
  push(durationProblem(a.readinessTimeout, 'analysis.readinessTimeout'))
  push(intProblem(a.maxRestarts, 'analysis.maxRestarts', 0, 100))
  if (a.http !== undefined) {
    if (!isPlainObject(a.http)) problems.push('analysis.http must be a mapping with "url".')
    else {
      const h = a.http
      problems.push(...unknownKeys(h, ['url', 'expectedStatus', 'probes', 'interval', 'minSuccessRate'], 'analysis.http'))
      push(httpUrlProblem(h.url, 'analysis.http.url'))
      push(intProblem(h.expectedStatus, 'analysis.http.expectedStatus', 100, 599))
      push(intProblem(h.probes, 'analysis.http.probes', 1, 100))
      push(durationProblem(h.interval, 'analysis.http.interval', 60))
      if (h.minSuccessRate !== undefined && (typeof h.minSuccessRate !== 'number' || !(h.minSuccessRate >= 0 && h.minSuccessRate <= 100))) {
        problems.push('analysis.http.minSuccessRate must be a percentage from 0 to 100.')
      }
    }
  }
  if (a.prometheus !== undefined) {
    if (!isPlainObject(a.prometheus)) problems.push('analysis.prometheus must be a mapping with "url", "query", "comparison" and "threshold".')
    else {
      const p = a.prometheus
      problems.push(...unknownKeys(p, ['url', 'query', 'comparison', 'threshold', 'allowNoData'], 'analysis.prometheus'))
      push(httpUrlProblem(p.url, 'analysis.prometheus.url'))
      if (typeof p.query !== 'string' || !p.query.trim() || p.query.length > 2000) problems.push('analysis.prometheus.query is required (PromQL, max 2000 characters).')
      if (!ANALYSIS_COMPARISONS.includes(p.comparison as typeof ANALYSIS_COMPARISONS[number])) {
        problems.push(`analysis.prometheus.comparison must be one of: ${ANALYSIS_COMPARISONS.join(' ')}.`)
      }
      if (typeof p.threshold !== 'number' || !Number.isFinite(p.threshold)) problems.push('analysis.prometheus.threshold must be a number.')
      if (p.allowNoData !== undefined && typeof p.allowNoData !== 'boolean') problems.push('analysis.prometheus.allowNoData must be true or false.')
    }
  }
  return problems
}

function blueGreenProblems(bg: unknown): string[] {
  if (bg === undefined) return []
  if (!isPlainObject(bg)) return ['blueGreen must be a mapping.']
  const problems = unknownKeys(bg, ['deployment', 'service', 'scaleDownDelay'], 'blueGreen')
  for (const p of [
    nameProblem(bg.deployment, 'blueGreen.deployment'),
    nameProblem(bg.service, 'blueGreen.service'),
    durationProblem(bg.scaleDownDelay, 'blueGreen.scaleDownDelay'),
  ]) if (p) problems.push(p)
  return problems
}

function canaryProblems(canary: unknown): string[] {
  if (!isPlainObject(canary)) return ['Canary deploys need a "canary" mapping with "steps", e.g. steps: [{ weight: 20, pause: 60s }].']
  const problems = unknownKeys(canary, ['deployment', 'service', 'steps', 'ingress'], 'canary')
  for (const p of [nameProblem(canary.deployment, 'canary.deployment'), nameProblem(canary.service, 'canary.service'), nameProblem(canary.ingress, 'canary.ingress')]) {
    if (p) problems.push(p)
  }
  if (canary.ingress !== undefined && canary.service === undefined) problems.push('canary.ingress needs canary.service (the Service the ingress routes to).')
  const steps = canary.steps
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) {
    problems.push(`canary.steps must be a list of 1 to ${MAX_STEPS} steps such as { weight: 20, pause: 60s }.`)
    return problems
  }
  let last = 0
  steps.forEach((step, i) => {
    const label = `canary.steps[${i + 1}]`
    if (!isPlainObject(step)) { problems.push(`${label} must be a mapping with "weight" and optional "pause".`); return }
    problems.push(...unknownKeys(step, ['weight', 'pause'], label))
    const w = step.weight
    if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > MAX_CANARY_WEIGHT) {
      problems.push(`${label}.weight must be a whole percentage from 1 to ${MAX_CANARY_WEIGHT}.`)
    } else {
      if (w <= last) problems.push(`${label}.weight must be greater than the previous step's weight.`)
      last = w
    }
    const p = durationProblem(step.pause, `${label}.pause`)
    if (p) problems.push(p)
  })
  return problems
}

/** Validation problems for a deploy stage's strategy, blueGreen, canary and analysis settings. */
export function strategyProblems(stage: DeployStageFields & { manifest?: string; run?: string }): string[] {
  const strategy = stage.strategy ?? 'rolling'
  if (!DEPLOY_STRATEGIES.includes(strategy)) return [`Unknown deploy strategy "${String(strategy)}". Use one of: ${DEPLOY_STRATEGIES.join(', ')}.`]
  const problems: string[] = []
  const tool = stage.deployTool ?? 'kubectl'
  if (strategy !== 'rolling' && tool !== 'kubectl') {
    problems.push(`Strategy "${strategy}" is only supported for kubectl manifest deploys; ${tool} deploys support "rolling" with analysis and automatic rollback.`)
  }
  if (stage.blueGreen !== undefined && strategy !== 'blue-green') problems.push('"blueGreen" settings need strategy: blue-green.')
  if (stage.canary !== undefined && strategy !== 'canary') problems.push('"canary" settings need strategy: canary.')
  if (strategy === 'blue-green') problems.push(...blueGreenProblems(stage.blueGreen))
  if (strategy === 'canary') problems.push(...canaryProblems(stage.canary))
  problems.push(...analysisProblems(stage.analysis))
  return problems
}

/** Drop the default "rolling" strategy and empty blocks; anything else is kept so validation can report misuse. */
export function normalizeStrategyFields<T extends DeployStageFields>(stage: T): T {
  const { strategy, blueGreen, canary, analysis, ...rest } = stage
  const out = { ...rest } as T
  const empty = (v: unknown) => v === undefined || v === null || (isPlainObject(v) && !Object.keys(v).length)
  if (strategy !== undefined && strategy !== 'rolling') out.strategy = strategy
  if (!empty(blueGreen)) out.blueGreen = blueGreen as BlueGreenSpec
  if (!empty(canary)) out.canary = canary as CanarySpec
  if (!empty(analysis)) out.analysis = analysis as AnalysisSpec
  return out
}

/** Copy of the strategy fields of a stage. */
export function pickStrategyFields(stage: DeployStageFields): DeployStageFields {
  const clone = <V>(v: V): V => JSON.parse(JSON.stringify(v))
  const out: DeployStageFields = {}
  if (stage.strategy && stage.strategy !== 'rolling') out.strategy = stage.strategy
  if (stage.blueGreen) out.blueGreen = clone(stage.blueGreen)
  if (stage.canary) out.canary = clone(stage.canary)
  if (stage.analysis) out.analysis = clone(stage.analysis)
  return out
}
