import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, loadPipelines, loadRuns, savePipelines, updateRun, type PipelineRunStatus } from '@/lib/data-store'
import { canApprove, deriveRunStatus, stageAwaitingApproval } from '@/lib/approvals'
import { isDagStages } from '@/lib/stage-graph'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { approverTeamRefs } from '@/lib/team-store'

// POST /api/runs/[id]/approval — approve or reject the stage a run is waiting on
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params

  let body: { decision?: unknown; comment?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid approval JSON.' }, { status: 400 }) }
  const decision = body?.decision
  if (decision !== 'approve' && decision !== 'reject') {
    return NextResponse.json({ error: 'decision must be "approve" or "reject".' }, { status: 400 })
  }
  const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 500) : ''

  const run = loadRuns().find(r => r.id === id)
  if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
  const stage = stageAwaitingApproval(run)
  if (run.status !== 'awaiting_approval' || !stage) {
    return NextResponse.json({ error: 'This run is not waiting for approval.' }, { status: 409 })
  }

  const detail = `pipeline=${run.pipelineId};run=${id};stage=${stage.name};environment=${stage.environment ?? 'none'}`
  const environments = loadEnvironments()
  if (!canApprove(auth, stage, environments, approverTeamRefs(environments))) {
    recordAuditBestEffort(auth.id, 'pipeline.run.approval', 'denied', detail, req)
    return NextResponse.json({ error: 'You are not an approver for this stage.' }, { status: 403 })
  }

  const now = new Date().toISOString()
  const approval = {
    ...stage.approval!,
    status: decision === 'approve' ? 'approved' as const : 'rejected' as const,
    decidedBy: auth.email,
    decidedAt: now,
    ...(comment ? { comment } : {}),
  }
  const decisionLog = `[approval] ${decision === 'approve' ? 'Approved' : 'Rejected'} by ${auth.email}${comment ? `: ${comment}` : ''}`
  const gateIdx = run.stages.indexOf(stage)
  const dag = isDagStages(run.stages)
  const stages = run.stages.map((s, i) => {
    if (i === gateIdx) {
      return decision === 'approve'
        ? { ...s, approval, logs: [...s.logs, decisionLog] }
        : { ...s, approval, status: 'cancelled' as const, finishedAt: now, logs: [...s.logs, decisionLog] }
    }
    if (decision === 'reject' && (dag ? i !== gateIdx : i > gateIdx) && (s.status === 'pending' || s.status === 'running')) {
      return { ...s, status: 'skipped' as const, finishedAt: now }
    }
    return s
  })

  // DAG runs may still have other branches running (the runner then picks the approved stage up itself),
  // or further gates waiting; linear runs go back to the queue.
  let status: PipelineRunStatus = decision === 'approve' ? 'pending' : 'cancelled'
  if (dag && decision === 'approve') {
    const derived = deriveRunStatus({ ...run, stages })
    status = derived === 'awaiting_approval' ? derived : stages.some(s => s.status === 'running') ? 'running' : 'pending'
  }
  const updated = updateRun(id, {
    stages,
    status,
    ...(decision === 'reject' ? {
      finishedAt: now,
      durationMs: new Date(now).getTime() - new Date(run.startedAt).getTime(),
      error: `Stage "${stage.name}" was rejected by ${auth.email}`,
    } : {}),
  })
  if (!updated) return NextResponse.json({ error: 'Run update failed.' }, { status: 500 })

  const pipelines = loadPipelines()
  const pIdx = pipelines.findIndex(p => p.id === run.pipelineId)
  if (pIdx !== -1 && pipelines[pIdx].lastRunId === id) {
    pipelines[pIdx].lastRunStatus = status
    pipelines[pIdx].updatedAt = now
    savePipelines(pipelines)
  }

  recordAuditBestEffort(auth.id, 'pipeline.run.approval', decision === 'approve' ? 'approved' : 'rejected', detail, req)
  return NextResponse.json(updated)
}
