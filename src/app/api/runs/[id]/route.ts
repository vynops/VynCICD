import { NextRequest, NextResponse } from 'next/server'
import { loadRuns, updateRun, loadEnvironments, type PipelineRunStatus } from '@/lib/data-store'
import { createIncident, loadIncidents } from '@/lib/oncall-store'
import { getSettings } from '@/lib/settings-store'
import { notifyBuildFailed, notifyBuildSucceeded, notifyIncidentOpened } from '@/lib/notifier'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'

const RUNNER_SECRET = process.env.RUNNER_SECRET ?? process.env.VYNCICD_SECRET ?? ''

function authRunner(req: NextRequest): boolean {
  const token = req.headers.get('x-runner-token') ?? ''
  return Boolean(RUNNER_SECRET) && token === RUNNER_SECRET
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

  // Enrich deploy stages with resolved environment variables
  const environments = loadEnvironments()
  const enriched = {
    ...run,
    stages: run.stages.map(stage => {
      if (stage.type !== 'deploy' || !stage.environment) return stage
      // Prefer env with clusterName set when there are duplicates by name
      const matching = environments.filter(e => e.name === stage.environment)
      const env = matching.find(e => e.clusterName || e.variables?.['CLUSTER']) ?? matching[0]
      // stage.clusterName takes priority over environment record lookup
      const resolvedCluster = stage.clusterName
        || env?.clusterName
        || (env?.variables?.['CLUSTER'] as string | undefined)
        || ''
      return {
        ...stage,
        deployEnvVars: {
          DEPLOY_ENV:     stage.environment,
          DEPLOY_CLUSTER: resolvedCluster,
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

  let body: { status: PipelineRunStatus; error?: string; finishedAt?: string; durationMs?: number }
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

  // Fallback notifications for direct PATCH transitions
  if (previous?.status !== body.status) {
    const emails = recipientsFromSettings()
    if (body.status === 'failed') {
      notifyBuildFailed({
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

    if (body.status === 'success') {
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
