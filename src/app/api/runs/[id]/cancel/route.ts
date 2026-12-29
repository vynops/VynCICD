import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, loadRuns, updateRun } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { pipelineEditProblem } from '@/lib/access'
import { loadTeamRefs } from '@/lib/team-store'

const ACTIVE = new Set(['pending', 'running', 'awaiting_approval'])

// POST /api/runs/[id]/cancel — stop an active native run. The runner notices the status change: it stops
// scheduling stages and deletes Kubernetes build pods that are still running; stage updates are refused.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const run = loadRuns().find(r => r.id === id)
  if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
  const detail = `pipeline=${run.pipelineId};run=${id}`
  const pipeline = loadPipelines().find(p => p.id === run.pipelineId)
  if (pipeline && (pipeline.executionMode ?? 'native') !== 'native') {
    return NextResponse.json({ error: 'Only native runs can be cancelled here; stop the job in Jenkins or Argo CD.' }, { status: 409 })
  }
  const ownerProblem = pipeline?.ownerTeams?.length ? pipelineEditProblem(auth, pipeline, loadTeamRefs()) : null
  if (ownerProblem) {
    recordAuditBestEffort(auth.id, 'pipeline.run.cancel', 'denied', `${detail};reason=team_access`, req)
    return NextResponse.json({ error: ownerProblem }, { status: 403 })
  }
  if (!ACTIVE.has(run.status)) {
    return NextResponse.json({ error: `Run is already ${run.status}.`, code: 'run_not_active' }, { status: 409 })
  }

  const now = new Date().toISOString()
  const note = `[cancel] Cancelled by ${auth.email}`
  const stages = run.stages.map(s => s.status === 'running' || s.status === 'pending'
    ? { ...s, status: 'cancelled' as const, finishedAt: now, logs: s.status === 'running' ? [...s.logs, note] : s.logs }
    : s)
  const durationMs = run.startedAt ? Math.max(0, Date.parse(now) - Date.parse(run.startedAt)) : undefined
  const updated = updateRun(id, {
    status: 'cancelled', stages, finishedAt: now, error: `Cancelled by ${auth.email}`,
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
  })
  recordAuditBestEffort(auth.id, 'pipeline.run.cancel', 'succeeded', detail, req)
  return NextResponse.json({ ok: true, run: updated })
}
