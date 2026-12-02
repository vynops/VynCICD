import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, savePipelines, loadRepos, addRun, updateRun, type StageRun } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { triggerJenkinsJob } from '@/lib/jenkins'
import { syncArgoApplication } from '@/lib/argocd'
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

  const stageRuns: StageRun[] = pipeline.stages.map(s => ({
    name: s.name,
    type: s.type,
    run: s.run,
    image: s.image,
    manifest: s.manifest,
    environment: s.environment,
    clusterName: s.clusterName,
    timeoutMinutes: s.timeoutMinutes ?? settings.defaultTimeoutMinutes,
    retryCount: s.retryCount ?? settings.defaultRetryCount,
    allowFailure: s.allowFailure,
    status: 'pending',
    logs: [],
    retries: 0,
  }))

  const run = addRun({
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    repoFullName: repo?.fullName ?? pipeline.repoFullName,
    branch: pipeline.branch === '**' ? 'main' : pipeline.branch,
    commit: 'manual',
    commitMessage: 'Manual run triggered',
    author: auth.name,
    authorEmail: auth.email,
    trigger: 'manual',
    status: 'pending',
    cloneUrl: repo?.cloneUrl,
    provider: repo?.provider,
    stages: stageRuns,
    startedAt: now,
    executionMode: pipeline.executionMode ?? 'native',
    ...(pipeline.executionMode === 'argocd' ? { argoCdApplication: pipeline.argoCdApplication } : {}),
  })

  if (pipeline.executionMode === 'argocd') {
    updateRun(run.id, {
      argoCdApplication: pipeline.argoCdApplication,
      argoCdUrl: settings.argoCdUrl,
    })
  }

  if (pipeline.executionMode === 'jenkinsfile') {
    try {
      const { queueUrl } = await triggerJenkinsJob(pipeline.jenkinsJob!, pipeline.jenkinsParameters ?? {})
      updateRun(run.id, { jenkinsQueueUrl: queueUrl })
    } catch (error) {
      updateRun(run.id, { status: 'failed', error: error instanceof Error ? error.message : 'Jenkins trigger failed.' })
    }
  }

  if (pipeline.executionMode === 'argocd') {
    try {
      await syncArgoApplication(pipeline.argoCdApplication!, pipeline.argoCdProject)
      updateRun(run.id, {
        status: 'running',
        argoCdApplication: pipeline.argoCdApplication,
        argoCdUrl: settings.argoCdUrl,
      })
    } catch (error) {
      updateRun(run.id, { status: 'failed', error: error instanceof Error ? error.message : 'Argo CD sync failed.' })
    }
  }

  const savedRun = updateRun(run.id, {}) ?? run
  pipelines[idx] = { ...pipeline, lastRunId: run.id, lastRunStatus: savedRun.status, lastRunAt: now, updatedAt: now }
  savePipelines(pipelines)
  recordAuditBestEffort(auth.id, 'pipeline.run.trigger', savedRun.status === 'failed' ? 'failed' : 'succeeded',
    `pipeline=${pipeline.id};run=${run.id};mode=${pipeline.executionMode ?? 'native'};status=${savedRun.status}`, req)

  console.log(`[manual-trigger] pipeline=${pipeline.name} run=${run.id}`)
  if (savedRun.status === 'failed') {
    return NextResponse.json({ ok: false, runId: run.id, error: savedRun.error ?? 'Pipeline execution could not be started.' }, { status: 502 })
  }
  return NextResponse.json({ ok: true, runId: run.id }, { status: 201 })
}
