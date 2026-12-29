import fs from 'fs'
import path from 'path'
import { loadEnvironments, loadPipelines, loadRepos, loadRuns, savePipelines, type Pipeline } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { deployStageProblems } from '@/lib/clusters'
import { startPipelineRun } from '@/lib/pipeline-dispatch'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { cronMatches, parseCron } from '@/lib/cron'

type ScheduleState = Record<string, string>   // pipelineId -> last fired minute (UTC ISO, minute precision)

const stateFile = () => path.join(process.cwd(), 'data', 'schedule-state.json')

function loadState(): ScheduleState {
  if (databaseEnabled()) return dbLoad<ScheduleState>('schedule-state.json') ?? {}
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as ScheduleState } catch { return {} }
}

function saveState(state: ScheduleState) {
  if (databaseEnabled()) return dbSave('schedule-state.json', state)
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
  const tmp = `${stateFile()}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, stateFile())
}

const ACTIVE = new Set(['pending', 'running', 'awaiting_approval'])

export function scheduledPipelinesDue(pipelines: Pipeline[], now: Date, timeZone: string, state: ScheduleState): Pipeline[] {
  const minuteKey = now.toISOString().slice(0, 16)
  return pipelines.filter(p => {
    if (!p.enabled || !p.schedule?.trim() || state[p.id] === minuteKey) return false
    try { return cronMatches(parseCron(p.schedule), now, timeZone) } catch { return false }
  })
}

/** Fire every pipeline whose schedule matches this minute. Missed minutes (e.g. downtime) are not backfilled. */
export async function runSchedulerTick(now = new Date()): Promise<string[]> {
  const settings = getSettings()
  const state = loadState()
  const due = scheduledPipelinesDue(loadPipelines(), now, settings.timezone || 'UTC', state)
  if (!due.length) return []
  const minuteKey = now.toISOString().slice(0, 16)
  for (const p of due) state[p.id] = minuteKey
  saveState(state)

  const started: string[] = []
  const runs = loadRuns()
  const repos = loadRepos()
  const envs = loadEnvironments()
  for (const pipeline of due) {
    const detail = `pipeline=${pipeline.id};schedule=${pipeline.schedule}`
    if (runs.some(r => r.pipelineId === pipeline.id && r.trigger === 'schedule' && ACTIVE.has(r.status))) {
      recordAuditBestEffort('scheduler', 'pipeline.run.trigger', 'skipped', `${detail};reason=previous_scheduled_run_active`)
      continue
    }
    if ((pipeline.executionMode ?? 'native') === 'native' && pipeline.definitionSource !== 'repo') {
      const problems = deployStageProblems(pipeline.stages, envs)
      if (problems.length) {
        recordAuditBestEffort('scheduler', 'pipeline.run.trigger', 'denied', `${detail};reason=invalid_deploy_target`)
        continue
      }
    }
    try {
      const repo = repos.find(r => r.id === pipeline.repoId)
      const run = await startPipelineRun(pipeline, {
        repoFullName: repo?.fullName ?? pipeline.repoFullName,
        branch: pipeline.branch === '**' ? 'main' : pipeline.branch,
        commit: 'scheduled',
        commitMessage: `Scheduled run (${pipeline.schedule})`,
        author: 'scheduler',
        authorEmail: '',
        trigger: 'schedule',
        cloneUrl: repo?.cloneUrl,
        provider: repo?.provider,
      }, settings)
      const at = new Date().toISOString()
      const pipelines = loadPipelines()
      const idx = pipelines.findIndex(p => p.id === pipeline.id)
      if (idx !== -1) {
        pipelines[idx] = { ...pipelines[idx], lastRunId: run.id, lastRunStatus: run.status, lastRunAt: at }
        savePipelines(pipelines)
      }
      recordAuditBestEffort('scheduler', 'pipeline.run.trigger', run.status === 'failed' ? 'failed' : 'succeeded', `${detail};run=${run.id}`)
      started.push(run.id)
    } catch (error) {
      console.error(`[scheduler] pipeline=${pipeline.id} failed to start`, error instanceof Error ? error.message : error)
      recordAuditBestEffort('scheduler', 'pipeline.run.trigger', 'failed', `${detail};reason=start_failed`)
    }
  }
  return started
}

export function startScheduler() {
  const runtime = globalThis as typeof globalThis & { schedulerStarted?: boolean }
  if (runtime.schedulerStarted || process.env.SCHEDULER_ENABLED === 'false') return
  runtime.schedulerStarted = true
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await runSchedulerTick() } catch (error) { console.error('[scheduler] tick failed', error instanceof Error ? error.message : error) }
    finally { running = false }
  }
  // Check twice a minute so every minute is seen even with timer drift; the state file prevents double fires.
  setInterval(() => { void tick() }, 20000).unref()
  void tick()
}
