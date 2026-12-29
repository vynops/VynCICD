import type { Deployment, Environment, PipelineRun } from '@/lib/data-store'

export interface DeploymentDora {
  scope: 'production' | 'all'          // production environments, or every environment when none is marked production
  environments: string[]
  deployments: number                   // change deployments in the window (rollbacks excluded)
  frequencyPerWeek: number
  leadTimeHours: number | null          // median: originating run start → deployment finished
  changeFailureRate: number | null      // % of completed change deployments that failed or were rolled back
  restoreMinutes: number | null         // mean: failed deployment → next healthy deployment in the same environment
  samples: { leadTime: number; completed: number; failures: number; restored: number }
}

const DAY = 24 * 60 * 60 * 1000
const COMPLETED = new Set(['healthy', 'degraded', 'failed', 'rolled_back'])

function time(value?: string): number {
  const t = value ? Date.parse(value) : NaN
  return Number.isFinite(t) ? t : NaN
}

function round1(n: number): number { return Math.round(n * 10) / 10 }

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function isFailure(d: Deployment): boolean {
  return d.status === 'failed' || d.status === 'rolled_back' || d.rolledBack === true
}

/** DORA metrics computed from deployment records rather than build proxies. */
export function computeDeploymentDora(input: {
  deployments: Deployment[]
  runs: PipelineRun[]
  environments: Environment[]
  now?: number
  days?: number
}): DeploymentDora {
  const now = input.now ?? Date.now()
  const days = input.days ?? 30
  const from = now - days * DAY
  const prodEnvs = input.environments.filter(e => e.type === 'production').map(e => e.name)
  const scope: DeploymentDora['scope'] = prodEnvs.length ? 'production' : 'all'
  const inScope = (d: Deployment) => !d._demo && (scope === 'all' || prodEnvs.includes(d.environment))

  const scoped = input.deployments.filter(inScope)
  const windowed = scoped.filter(d => time(d.deployedAt) > from && time(d.deployedAt) <= now)
  const changes = windowed.filter(d => d.origin !== 'rollback')

  const runsById = new Map(input.runs.map(r => [r.id, r]))
  const depsById = new Map(input.deployments.map(d => [d.id, d]))
  const originRunStart = (d: Deployment): number => {
    let current: Deployment | undefined = d
    const seen = new Set<string>()
    while (current?.promotedFrom && !seen.has(current.id) && depsById.has(current.promotedFrom)) {
      seen.add(current.id)
      current = depsById.get(current.promotedFrom)
    }
    return time(current ? runsById.get(current.runId)?.startedAt : undefined)
  }

  const leadTimes: number[] = []
  for (const d of changes) {
    if (d.status !== 'healthy' && d.status !== 'degraded') continue
    const start = originRunStart(d)
    const end = time(d.finishedAt ?? d.deployedAt)
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) leadTimes.push((end - start) / 3600000)
  }

  const completed = changes.filter(d => COMPLETED.has(d.status) || d.rolledBack)
  const failures = completed.filter(isFailure)

  const restores: number[] = []
  const byEnv = new Map<string, Deployment[]>()
  for (const d of scoped) {
    const list = byEnv.get(d.environment) ?? []
    list.push(d)
    byEnv.set(d.environment, list)
  }
  for (const list of byEnv.values()) list.sort((a, b) => time(a.deployedAt) - time(b.deployedAt))
  for (const failed of windowed.filter(isFailure)) {
    const start = time(failed.deployedAt)
    const next = (byEnv.get(failed.environment) ?? []).find(d =>
      d.id !== failed.id && d.status === 'healthy' && time(d.deployedAt) > start)
    const end = next ? time(next.finishedAt ?? next.deployedAt) : NaN
    if (Number.isFinite(end) && end >= start) restores.push((end - start) / 60000)
  }

  return {
    scope,
    environments: scope === 'production' ? prodEnvs : [...byEnv.keys()],
    deployments: changes.length,
    frequencyPerWeek: round1(changes.length / days * 7),
    leadTimeHours: leadTimes.length ? round1(median(leadTimes)) : null,
    changeFailureRate: completed.length ? round1(failures.length / completed.length * 100) : null,
    restoreMinutes: restores.length ? Math.round(restores.reduce((s, n) => s + n, 0) / restores.length) : null,
    samples: { leadTime: leadTimes.length, completed: completed.length, failures: failures.length, restored: restores.length },
  }
}
