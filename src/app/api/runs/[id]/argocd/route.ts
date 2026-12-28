import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getArgoApplication } from '@/lib/argocd'
import { loadRuns, updateRun, loadPipelines, savePipelines } from '@/lib/data-store'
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

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const run = loadRuns().find(item => item.id === id)
  if (!run || run.executionMode !== 'argocd') {
    return NextResponse.json({ error: 'Argo CD run not found' }, { status: 404 })
  }
  if (!run.argoCdApplication?.trim()) {
    return NextResponse.json({ error: 'This run has no saved Argo CD application reference and cannot be refreshed. Review the pipeline configuration before starting another run.' }, { status: 409 })
  }

  try {
    const app = await getArgoApplication(run.argoCdApplication)
    const sync = app.status?.sync?.status ?? 'Unknown'
    const health = app.status?.health?.status ?? 'Unknown'
    const operation = app.status?.operationState?.phase ?? ''
    const terminal = health === 'Healthy' && sync === 'Synced'
    const failed = ['Failed', 'Error'].includes(operation) || health === 'Degraded'
    const status = terminal ? 'success' : failed ? 'failed' : 'running'
    const finishedAt = new Date().toISOString()
    const patch = {
      status: status as 'success' | 'failed' | 'running',
      argoCdSyncStatus: sync,
      argoCdHealthStatus: health,
      ...(terminal || failed ? {
        finishedAt,
        ...(run.startedAt ? { durationMs: Date.parse(finishedAt) - Date.parse(run.startedAt) } : {}),
      } : {}),
      ...(failed ? { error: app.status?.health?.message ?? `Argo CD operation ${operation || health}.` } : {}),
    }
    const updated = updateRun(id, patch)
    syncPipelineStatus(id, status)
    if (status === 'success') {
      const namespace = app.spec?.destination?.namespace
      try {
        const deployment = recordExternalDeployment(id, { fallbackEnvironment: namespace, k8sNamespace: namespace })
        if (deployment) recordAuditBestEffort('argocd', 'deployment.complete', 'succeeded',
          `deployment=${deployment.id};run=${id};environment=${deployment.environment}`, req)
      } catch { /* non-fatal */ }
    }
    return NextResponse.json({ run: updated ?? run, application: app })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Argo CD polling failed.' }, { status: 502 })
  }
}
