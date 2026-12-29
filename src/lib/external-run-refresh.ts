import { getArgoApplication } from '@/lib/argocd'
import { getJenkinsBuild, getJenkinsQueue } from '@/lib/jenkins'
import { loadRuns, updateRun, loadPipelines, savePipelines, type PipelineRun } from '@/lib/data-store'
import { recordExternalDeployment } from '@/lib/external-deployment'
import { recordAuditBestEffort } from '@/lib/audit-store'

function syncPipelineStatus(runId: string, status: string) {
  const run = loadRuns().find(item => item.id === runId)
  if (!run) return
  const pipelines = loadPipelines()
  const index = pipelines.findIndex(item => item.id === run.pipelineId)
  if (index === -1 || pipelines[index].lastRunId !== runId) return
  pipelines[index] = { ...pipelines[index], lastRunStatus: status as typeof pipelines[number]['lastRunStatus'] }
  savePipelines(pipelines)
}

/** Polls Argo CD once and applies the result to the run. Throws when Argo CD cannot be reached. */
export async function refreshArgoRun(run: PipelineRun, req?: Request) {
  const app = await getArgoApplication(run.argoCdApplication!)
  const sync = app.status?.sync?.status ?? 'Unknown'
  const health = app.status?.health?.status ?? 'Unknown'
  const operation = app.status?.operationState?.phase ?? ''
  const terminal = health === 'Healthy' && sync === 'Synced'
  const failed = ['Failed', 'Error'].includes(operation) || health === 'Degraded'
  const status = terminal ? 'success' : failed ? 'failed' : 'running'
  const finishedAt = new Date().toISOString()
  const updated = updateRun(run.id, {
    status: status as 'success' | 'failed' | 'running',
    argoCdSyncStatus: sync,
    argoCdHealthStatus: health,
    ...(terminal || failed ? {
      finishedAt,
      ...(run.startedAt ? { durationMs: Date.parse(finishedAt) - Date.parse(run.startedAt) } : {}),
    } : {}),
    ...(failed ? { error: app.status?.health?.message ?? `Argo CD operation ${operation || health}.` } : {}),
  })
  syncPipelineStatus(run.id, status)
  if (status === 'success') {
    const namespace = app.spec?.destination?.namespace
    try {
      const deployment = recordExternalDeployment(run.id, { fallbackEnvironment: namespace, k8sNamespace: namespace })
      if (deployment) recordAuditBestEffort('argocd', 'deployment.complete', 'succeeded',
        `deployment=${deployment.id};run=${run.id};environment=${deployment.environment}`, req)
    } catch { /* non-fatal */ }
  }
  return { run: updated ?? run, application: app }
}

/** Polls the Jenkins queue/build once and applies the result to the run. */
export async function refreshJenkinsRun(run: PipelineRun, req?: Request): Promise<PipelineRun> {
  const id = run.id
  if (run.status === 'pending' && run.jenkinsQueueUrl) {
    const queue = await getJenkinsQueue(run.jenkinsQueueUrl)
    if (queue.cancelled) {
      updateRun(id, { status: 'failed', error: queue.why ?? 'Jenkins queue item was cancelled.' })
      syncPipelineStatus(id, 'failed')
    } else if (queue.executable) {
      updateRun(id, { status: 'running', jenkinsBuildNumber: queue.executable.number, jenkinsBuildUrl: queue.executable.url })
      syncPipelineStatus(id, 'running')
    }
  }

  const current = loadRuns().find(item => item.id === id) ?? run
  if (current.jenkinsBuildUrl && (current.status === 'running' || current.status === 'pending')) {
    const build = await getJenkinsBuild(current.jenkinsBuildUrl)
    if (!build.building && build.result) {
      const finishedAt = new Date().toISOString()
      const status = build.result === 'SUCCESS' ? 'success' : build.result === 'ABORTED' ? 'cancelled' : 'failed'
      updateRun(id, {
        status,
        error: build.result === 'SUCCESS' ? undefined : `Jenkins build finished with ${build.result}.`,
        jenkinsBuildNumber: build.number,
        jenkinsBuildUrl: build.url,
        finishedAt,
        durationMs: current.startedAt ? new Date(finishedAt).getTime() - new Date(current.startedAt).getTime() : undefined,
      })
      syncPipelineStatus(id, status)
      if (build.result === 'SUCCESS') {
        try {
          const deployment = recordExternalDeployment(id)
          if (deployment) recordAuditBestEffort('jenkins', 'deployment.complete', 'succeeded',
            `deployment=${deployment.id};run=${id};environment=${deployment.environment}`, req)
        } catch { /* non-fatal */ }
      }
    }
  }
  return loadRuns().find(item => item.id === id) ?? current
}

const ACTIVE = new Set(['pending', 'running'])

/** Refreshes every unfinished Argo CD / Jenkins run so they complete without anyone opening the run page. */
export async function refreshActiveExternalRuns(): Promise<number> {
  const active = loadRuns().filter(run => ACTIVE.has(run.status) && (
    (run.executionMode === 'argocd' && run.argoCdApplication?.trim()) ||
    (run.executionMode === 'jenkinsfile' && (run.jenkinsQueueUrl || run.jenkinsBuildUrl))
  ))
  for (const run of active) {
    try {
      if (run.executionMode === 'argocd') await refreshArgoRun(run)
      else await refreshJenkinsRun(run)
    } catch (error) {
      console.warn(`[external-poller] run=${run.id} mode=${run.executionMode} refresh failed: ${error instanceof Error ? error.message : error}`)
    }
  }
  return active.length
}

export function startExternalRunPoller() {
  const runtime = globalThis as typeof globalThis & { externalRunPollerStarted?: boolean }
  if (runtime.externalRunPollerStarted || process.env.EXTERNAL_RUN_POLLER_ENABLED === 'false') return
  runtime.externalRunPollerStarted = true
  const intervalMs = Math.max(10000, Number(process.env.EXTERNAL_RUN_POLL_INTERVAL_MS) || 30000)
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await refreshActiveExternalRuns() } catch (error) { console.error('[external-poller] tick failed', error instanceof Error ? error.message : error) }
    finally { running = false }
  }
  setInterval(() => { void tick() }, intervalMs).unref()
  void tick()
}
