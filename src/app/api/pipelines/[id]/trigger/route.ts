import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, savePipelines, loadRepos } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { startPipelineRun } from '@/lib/pipeline-dispatch'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'pipeline.run.trigger', 'denied', `http=${auth.status}`, req)
    return auth
  }

  const { id } = await params
  const pipelines = loadPipelines()
  const idx = pipelines.findIndex(p => p.id === id)
  if (idx === -1) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'failed', `pipeline=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'Pipeline not found' }, { status: 404 })
  }

  const pipeline = pipelines[idx]
  if (!pipeline.enabled) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=disabled`, req)
    return NextResponse.json({ error: 'Pipeline is disabled' }, { status: 409 })
  }
  if (pipeline.executionMode === 'argocd' && !pipeline.argoCdApplication?.trim()) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'failed', `pipeline=${id};reason=argocd_application_missing`, req)
    return NextResponse.json({ error: 'Configure an Argo CD application before triggering this pipeline.' }, { status: 400 })
  }
  const repos = loadRepos()
  const repo = repos.find(r => r.id === pipeline.repoId)
  const settings = getSettings()
  const now = new Date().toISOString()

  const run = await startPipelineRun(pipeline, {
    repoFullName: repo?.fullName ?? pipeline.repoFullName,
    branch: pipeline.branch === '**' ? 'main' : pipeline.branch,
    commit: 'manual',
    commitMessage: 'Manual run triggered',
    author: auth.name,
    authorEmail: auth.email,
    trigger: 'manual',
    cloneUrl: repo?.cloneUrl,
    provider: repo?.provider,
  }, settings)
  pipelines[idx] = { ...pipeline, lastRunId: run.id, lastRunStatus: run.status, lastRunAt: now, updatedAt: now }
  savePipelines(pipelines)
  recordAuditBestEffort(auth.id, 'pipeline.run.trigger', run.status === 'failed' ? 'failed' : 'succeeded',
    `pipeline=${pipeline.id};run=${run.id};mode=${pipeline.executionMode ?? 'native'};status=${run.status}`, req)

  console.log(`[manual-trigger] pipeline=${pipeline.name} run=${run.id}`)
  if (run.status === 'failed') {
    return NextResponse.json({ ok: false, runId: run.id, error: run.error ?? 'Pipeline execution could not be started.' }, { status: 502 })
  }
  return NextResponse.json({ ok: true, runId: run.id }, { status: 201 })
}
