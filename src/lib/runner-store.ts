import { loadRunnerRecords, loadRuns, saveRunnerRecords, updateRun, type PipelineRun, type RunnerInfo } from '@/lib/data-store'
import { LABEL_RE } from '@/lib/pipeline-spec'

// Runner registry and atomic job claiming. Claims run synchronously (load → pick → save with no await in
// between), so two runners polling the same app process can never receive the same run.

export const RUNNER_ONLINE_MS = 60_000
const RUNNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

export function validRunnerId(value: unknown): value is string {
  return typeof value === 'string' && RUNNER_ID_RE.test(value)
}

/** Clean runner labels; invalid entries are dropped. */
export function cleanLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value.filter((l): l is string => typeof l === 'string').map(l => l.trim()).filter(l => LABEL_RE.test(l)))).sort().slice(0, 50)
}

/** A runner can take a run when it has every label the run requires. */
export function labelsMatch(required: string[] | undefined, offered: string[]): boolean {
  return (required ?? []).every(label => offered.includes(label))
}

export interface HeartbeatInput {
  id: string
  hostname?: unknown
  labels?: unknown
  version?: unknown
  capacity?: unknown
  running?: unknown
}

export function recordHeartbeat(input: HeartbeatInput, now = new Date()): RunnerInfo {
  const runners = loadRunnerRecords()
  const idx = runners.findIndex(r => r.id === input.id)
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
  const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1000 ? (v as number) : 0)
  const info: RunnerInfo = {
    id: input.id,
    hostname: text(input.hostname, 200) || input.id,
    labels: cleanLabels(input.labels),
    ...(text(input.version, 50) ? { version: text(input.version, 50) } : {}),
    capacity: count(input.capacity),
    running: count(input.running),
    lastSeen: now.toISOString(),
    registeredAt: idx === -1 ? now.toISOString() : runners[idx].registeredAt,
  }
  if (idx === -1) runners.push(info)
  else runners[idx] = info
  saveRunnerRecords(runners)
  return info
}

export function listRunners(now = Date.now()): (RunnerInfo & { online: boolean })[] {
  return loadRunnerRecords()
    .map(r => ({ ...r, online: now - Date.parse(r.lastSeen) <= RUNNER_ONLINE_MS }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id))
}

export function removeRunner(id: string): boolean {
  const runners = loadRunnerRecords()
  const next = runners.filter(r => r.id !== id)
  if (next.length === runners.length) return false
  saveRunnerRecords(next)
  return true
}

/** Pending native runs this runner may take, oldest first. */
export function claimableRuns(runs: PipelineRun[], labels: string[]): PipelineRun[] {
  return runs
    .filter(r => r.status === 'pending' && (r.executionMode ?? 'native') === 'native' && labelsMatch(r.runsOn, labels))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
}

/** Atomically mark up to `max` matching pending runs as running and claimed by `runnerId`. */
export function claimRuns(runnerId: string, labels: string[], max: number, now = new Date()): PipelineRun[] {
  if (max < 1) return []
  const picked = claimableRuns(loadRuns(), labels).slice(0, max)
  const at = now.toISOString()
  // updateRun is synchronous, so the pick and the status change happen with no interleaving request.
  return picked
    .map(r => updateRun(r.id, { status: 'running', claimedBy: runnerId, claimedAt: at }))
    .filter((r): r is PipelineRun => !!r)
}
