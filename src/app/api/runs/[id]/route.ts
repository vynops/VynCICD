import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadRuns, updateRun, loadEnvironments, loadPipelines, type PipelineRunStatus } from '@/lib/data-store'
import { createIncident, loadIncidents } from '@/lib/oncall-store'
import { getSettings } from '@/lib/settings-store'
import { notifyBuildFailed, notifyBuildSucceeded, notifyIncidentOpened } from '@/lib/notifier'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { resolveDeployTarget } from '@/lib/clusters'
import { gateSatisfied } from '@/lib/approvals'

function authRunner(req: NextRequest): boolean {
  return runnerTokenValid(req.headers.get('x-runner-token'))
}

function recipientsFromSettings(): string[] {
  const s = getSettings()
  return (s.alertRecipients ?? '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)
}

// GET /api/runs/[id] — fetch single run (runner or authenticated user)
// Deploy stages are enriched with $DEPLOY_* env vars resolved from the environment record
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!authRunner(req)) {
    const auth = await requireRole(req, 'viewer')
    if (auth instanceof NextResponse) return auth
  }
  const { id } = await params
  const runs = loadRuns()
  const run = runs.find(r => r.id === id)
  if (!run) return NextResponse.json({ error: 'not found' }, { status: 404 })

  // Enrich deploy stages with the environment's registered cluster
  const environments = loadEnvironments()
  const enriched = {
    ...run,
    stages: run.stages.map(stage => {
      if (stage.type !== 'deploy' || !stage.environment) return stage
      const target = resolveDeployTarget(stage.environment, environments)
      const env = environments.find(e => e.name === stage.environment)
      return {
        ...stage,
        deployEnvVars: {
          DEPLOY_ENV:     stage.environment,
          DEPLOY_CLUSTER: target.ok ? target.cluster.name : '',
          DEPLOY_URL:     env?.url ?? '',
        },
      }
    }),
  }
  return NextResponse.json(enriched)
}

// PATCH /api/runs/[id] — runner updates overall run status
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!authRunner(req)) {
    recordAuditBestEffort('anonymous', 'pipeline.run.complete', 'denied', 'reason=invalid_runner_auth', req)
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  let body: { status: PipelineRunStatus; error?: string; finishedAt?: string; durationMs?: number; checkoutSha?: string }
  try { body = await req.json() } catch {
    recordAuditBestEffort('runner', 'pipeline.run.complete', 'failed', `run=${id};reason=invalid_json`, req)
    return NextResponse.json({ error: 'Invalid run JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !['pending', 'running', 'success', 'failed', 'cancelled', 'skipped'].includes(body.status)) {
    recordAuditBestEffort('runner', 'pipeline.run.complete', 'failed', `run=${id};reason=status_required`, req)
    return NextResponse.json({ error: 'A valid run status is required.' }, { status: 400 })
  }

  const now = new Date().toISOString()
  const isTerminal = body.status === 'success' || body.status === 'failed' || body.status === 'cancelled'
  const previous = loadRuns().find(r => r.id === id)

  // Only an approver (via /approval) moves a run out of awaiting_approval, and success needs every gate passed.
  if (previous?.status === 'awaiting_approval') {
    recordAuditBestEffort('runner', 'pipeline.run.complete', 'denied', `run=${id};reason=awaiting_approval`, req)
    return NextResponse.json({ error: 'Run is waiting for approval.', code: 'approval_required' }, { status: 409 })
  }
  // A user-cancelled run stays cancelled; the runner may still report a late failure or success.
  if (previous?.status === 'cancelled' && body.status !== 'cancelled') {
    recordAuditBestEffort('runner', 'pipeline.run.complete', 'denied', `run=${id};reason=run_cancelled`, req)
    return NextResponse.json({ error: 'Run was cancelled.', code: 'run_not_active' }, { status: 409 })
  }
  if (previous && body.status === 'success') {
    const environments = loadEnvironments()
    const blocked = previous.stages.some(s => !['success', 'skipped'].includes(s.status)
      || s.status === 'success' && !gateSatisfied(s, previous.trigger, environments))
    if (blocked) {
      recordAuditBestEffort('runner', 'pipeline.run.complete', 'denied', `run=${id};reason=stages_incomplete_or_unapproved`, req)
      return NextResponse.json({ error: 'Run cannot succeed until every stage has finished and every gate is approved.', code: 'approval_required' }, { status: 409 })
    }
  }
  const checkoutSha = typeof body.checkoutSha === 'string' && /^[0-9a-f]{40,64}$/.test(body.checkoutSha)
    && !previous?.commitSha && !previous?.checkoutSha ? body.checkoutSha : undefined

  // Calculate durationMs server-side if not provided by runner and status is terminal
  let durationMs = body.durationMs
  if (durationMs === undefined && isTerminal) {
    const runs = loadRuns()
    const run = runs.find(r => r.id === id)
    if (run?.startedAt) {
      durationMs = new Date(now).getTime() - new Date(run.startedAt).getTime()
    }
  }

  const updated = updateRun(id, {
    status: body.status,
    ...(body.error ? { error: body.error } : {}),
    ...(checkoutSha ? { checkoutSha } : {}),
    finishedAt: body.finishedAt ?? now,
    ...(durationMs !== undefined ? { durationMs } : {}),
  })

  if (!updated) {
    recordAuditBestEffort('runner', 'pipeline.run.complete', 'failed', `run=${id};reason=run_not_found`, req)
    return NextResponse.json({ error: 'not found' }, { status: 404 })
  }
  if (previous?.status !== body.status && ['success', 'failed', 'cancelled'].includes(body.status)) {
    recordAuditBestEffort('runner', 'pipeline.run.complete', body.status === 'success' ? 'succeeded' : body.status,
      `pipeline=${updated.pipelineId};run=${id};status=${body.status}`, req)
  }

  // Auto-create incident if run transitions to failed
  let createdIncident: ReturnType<typeof createIncident> | null = null
  if (body.status === 'failed') {
    try {
      const existing = loadIncidents().find(i => i.runId === id && i.status !== 'resolved')
      if (!existing) {
        createdIncident = createIncident({
          title: `Pipeline failed: ${updated.pipelineName} on ${updated.branch}`,
          severity: 'medium',
          status: 'open',
          category: 'build-failure',
          source: updated.pipelineName,
          runId: id,
          repo: updated.repoFullName,
          branch: updated.branch,
          commit: updated.commit,
          author: updated.author,
        })
      }
    } catch { /* non-fatal */ }
  }

  // Fallback notifications for direct PATCH transitions (pipelines with their own settings use the run status listener)
  if (previous?.status !== body.status) {
    const emails = recipientsFromSettings()
    const ownNotifications = Boolean(loadPipelines().find(p => p.id === updated.pipelineId)?.notifications)
    if (body.status === 'failed') {
      if (!ownNotifications) notifyBuildFailed({
        pipeline: updated.pipelineName,
        repo: updated.repoFullName,
        branch: updated.branch,
        commit: updated.commit,
        author: updated.author,
        error: body.error ?? 'Run failed',
        runUrl: `/runs/${id}`,
        emails,
      }).catch(() => {})

      if (createdIncident) {
        await notifyIncidentOpened({
          incidentId: createdIncident.id,
          title: createdIncident.title,
          severity: createdIncident.severity,
          category: createdIncident.category,
          source: createdIncident.source,
          runId: createdIncident.runId,
          repo: createdIncident.repo,
          branch: createdIncident.branch,
          commit: createdIncident.commit,
          emails,
        }).catch(() => {})
      }
    }

    if (body.status === 'success' && !ownNotifications) {
      notifyBuildSucceeded({
        pipeline: updated.pipelineName,
        repo: updated.repoFullName,
        branch: updated.branch,
        commit: updated.commit,
        author: updated.author,
        durationMs: durationMs ?? updated.durationMs ?? 0,
        emails,
      }).catch(() => {})
    }
  }

  return NextResponse.json({ ok: true })
}
