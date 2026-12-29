import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadRuns, updateRun, savePipelines, loadPipelines, addDeployment, updateDeployment, loadEnvironments, type PipelineRunStatus } from '@/lib/data-store'
import { deploymentFields, failedDeploymentStatus, parseDeployReport } from '@/lib/deploy-record'
import { approvalReason, deriveRunStatus, gateSatisfied, pendingApproval, stageApprovers, stageUpdateProblem } from '@/lib/approvals'
import { isDagStages } from '@/lib/stage-graph'
import { createIncident, loadIncidents } from '@/lib/oncall-store'
import { getSettings } from '@/lib/settings-store'
import { notifyBuildFailed, notifyBuildSucceeded, notifyDeployFailed, notifyIncidentOpened } from '@/lib/notifier'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { approverTeamRefs } from '@/lib/team-store'
import { evaluateDeployPolicy } from '@/lib/policy-gate'
import type { PolicyDecision } from '@/lib/policy'

function authRunner(req: NextRequest): boolean {
  return runnerTokenValid(req.headers.get('x-runner-token'))
}

interface StageUpdate {
  stage: string
  status: PipelineRunStatus
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  exitCode?: number
  image?: string
  k8sNamespace?: string
  deployment?: unknown
}

function recipientsFromSettings(): string[] {
  const s = getSettings()
  return (s.alertRecipients ?? '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)
}

// POST /api/runs/[id]/stage — runner reports stage status change
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!authRunner(req)) {
    recordAuditBestEffort('anonymous', 'pipeline.run.stage', 'denied', 'reason=invalid_runner_auth', req)
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  let body: StageUpdate
  try { body = await req.json() } catch {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'failed', `run=${id};reason=invalid_json`, req)
    return NextResponse.json({ error: 'Invalid stage JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || typeof body.stage !== 'string' || !body.stage
    || !['pending', 'running', 'success', 'failed', 'cancelled', 'skipped'].includes(body.status)) {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'failed', `run=${id};reason=invalid_update`, req)
    return NextResponse.json({ error: 'stage and status required' }, { status: 400 })
  }

  const runs = loadRuns()
  const run = runs.find(r => r.id === id)
  if (!run) {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'failed', `run=${id};reason=run_not_found`, req)
    return NextResponse.json({ error: 'run not found' }, { status: 404 })
  }

  // Deploy policies may call OPA, so they are evaluated before the synchronous update below and applied
  // only once the stage has passed its approval gate and the transition is legal.
  const pre = run.stages.find(s => s.name === body.stage)
  let policyDecision: PolicyDecision | null | undefined
  if (body.status === 'running' && pre?.type === 'deploy' && !run.untrusted) {
    try {
      policyDecision = await evaluateDeployPolicy(run, pre, loadEnvironments())
    } catch (error) {
      console.error('[policy] evaluation failed', error instanceof Error ? error.message : error)
      policyDecision = { allowed: false, reasons: ['Deploy policy could not be evaluated (fail closed).'], sources: ['error'] }
    }
    const fresh = loadRuns().find(r => r.id === id)
    if (fresh) Object.assign(run, fresh)
  }

  const stageIdx = run.stages.findIndex(s => s.name === body.stage)
  if (stageIdx === -1) {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'failed', `run=${id};reason=stage_not_found`, req)
    return NextResponse.json({ error: 'stage not found' }, { status: 404 })
  }

  const environments = loadEnvironments()
  const target = run.stages[stageIdx]
  if (run.untrusted && target.type === 'deploy' && body.status !== 'skipped') {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'denied', `run=${id};stage=${body.stage};reason=untrusted_run`, req)
    return NextResponse.json({ error: 'Deploy stages never run for pull requests from forks.', code: 'untrusted_run' }, { status: 409 })
  }
  if (body.status === 'running' && target.approval?.status === 'rejected') {
    return NextResponse.json({ error: 'Stage approval was rejected.', code: 'approval_rejected' }, { status: 409 })
  }
  // A gated stage can only finish after approval.
  if (['success', 'failed', 'cancelled'].includes(body.status) && !gateSatisfied(target, run.trigger, environments)) {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'denied', `run=${id};stage=${body.stage};reason=approval_required`, req)
    return NextResponse.json({ error: 'Stage requires approval before it can finish.', code: 'approval_required' }, { status: 409 })
  }
  // Stages advance in order through legal transitions, so a gate cannot be skipped or jumped.
  const problem = stageUpdateProblem(run, stageIdx, body.status, environments)
  if (problem) {
    recordAuditBestEffort('runner', 'pipeline.run.stage', 'denied', `run=${id};stage=${body.stage};status=${body.status};reason=${problem}`, req)
    const code = run.status === 'awaiting_approval' && !isDagStages(run.stages) ? 'approval_required' : problem
    return NextResponse.json({ error: `Stage update rejected: ${problem.replace(/_/g, ' ')}.`, code }, { status: 409 })
  }

  if (body.status === 'running' && target.approval?.status !== 'approved') {
    const reason = approvalReason(target, run.trigger, environments)
    if (reason) {
      if (target.approval?.status !== 'pending') {
        run.stages[stageIdx] = {
          ...target,
          status: 'pending',
          approval: pendingApproval(reason, stageApprovers(target, environments, approverTeamRefs(environments))),
        }
        updateRun(id, { stages: run.stages, status: isDagStages(run.stages) ? deriveRunStatus(run) : 'awaiting_approval' })
        recordAuditBestEffort('runner', 'pipeline.run.approval_requested', 'pending',
          `pipeline=${run.pipelineId};run=${id};stage=${body.stage};environment=${target.environment ?? 'none'}`, req)
      } else {
        updateRun(id, { status: isDagStages(run.stages) ? deriveRunStatus(run) : 'awaiting_approval' })
      }
      return NextResponse.json({ error: reason, code: 'approval_required' }, { status: 409 })
    }
  }

  if (body.status === 'running' && target.type === 'deploy') {
    if (policyDecision === undefined) {
      return NextResponse.json({ error: 'Deploy policy was not evaluated (fail closed).', code: 'policy_denied', reasons: ['Deploy policy was not evaluated.'] }, { status: 409 })
    }
    if (policyDecision) {
      const reasons = policyDecision.reasons
      recordAuditBestEffort('runner', 'policy.decision', policyDecision.allowed ? 'allowed' : 'denied',
        `pipeline=${run.pipelineId};run=${id};stage=${body.stage};environment=${target.environment ?? 'none'};sources=${policyDecision.sources.join(',')}${reasons.length ? `;reasons=${reasons.join(' | ').slice(0, 1500)}` : ''}`, req)
      if (!policyDecision.allowed) {
        const now = new Date().toISOString()
        run.stages[stageIdx] = {
          ...target,
          status: 'failed',
          startedAt: body.startedAt ?? now,
          finishedAt: now,
          durationMs: 0,
          exitCode: 1,
          logs: [...(target.logs ?? []), `[policy] deploy to "${target.environment}" denied by policy:`, ...reasons.map(r => `[policy] - ${r}`)],
        }
        const runStatus = deriveRunStatus(run)
        updateRun(id, {
          stages: run.stages,
          status: runStatus,
          error: `Deploy stage "${body.stage}" denied by policy: ${reasons[0] ?? 'denied'}`,
          ...(runStatus === 'failed' && !run.finishedAt ? { finishedAt: now } : {}),
        })
        return NextResponse.json({ error: 'Deploy denied by policy.', code: 'policy_denied', reasons }, { status: 409 })
      }
    }
  }

  run.stages[stageIdx] = {
    ...run.stages[stageIdx],
    status: body.status,
    ...(body.startedAt && { startedAt: body.startedAt }),
    ...(body.finishedAt && { finishedAt: body.finishedAt }),
    ...(body.durationMs !== undefined && { durationMs: body.durationMs }),
    ...(body.exitCode !== undefined && { exitCode: body.exitCode }),
  }

  // Derive overall run status from stages
  const runStatus: PipelineRunStatus = deriveRunStatus(run)

  const now = new Date().toISOString()
  const isTerminal = runStatus === 'success' || runStatus === 'failed' || runStatus === 'cancelled'

  const updated = updateRun(id, {
    stages: run.stages,
    status: runStatus,
    ...(run.status === 'pending' && runStatus === 'running' ? { startedAt: now } : {}),
    ...(isTerminal && !run.finishedAt
      ? {
          finishedAt: now,
          durationMs: new Date(now).getTime() - new Date(run.startedAt).getTime(),
        }
      : {}),
  })

  if (!updated) return NextResponse.json({ error: 'update failed' }, { status: 500 })
  recordAuditBestEffort('runner', 'pipeline.run.stage', body.status,
    `pipeline=${run.pipelineId};run=${id};stage=${body.stage}`, req)
  if (run.stages[stageIdx].type === 'deploy' && body.status === 'failed') {
    recordAuditBestEffort('runner', 'deployment.complete', 'failed',
      `run=${id};environment=${run.stages[stageIdx].environment ?? 'unknown'}`, req)
  }
  if (run.status !== runStatus && ['success', 'failed', 'cancelled'].includes(runStatus)) {
    recordAuditBestEffort('runner', 'pipeline.run.complete', runStatus === 'success' ? 'succeeded' : runStatus,
      `pipeline=${run.pipelineId};run=${id};status=${runStatus}`, req)
  }

  // Auto-create incident when a run transitions to failed
  let createdIncident: ReturnType<typeof createIncident> | null = null
  if (runStatus === 'failed' && run.status !== 'failed') {
    try {
      const existing = loadIncidents().find(i => i.runId === id && i.status !== 'resolved')
      if (!existing) {
        const failedStage = run.stages.find(s => s.status === 'failed')
        const stageType = failedStage?.type ?? 'run'
        const category = stageType === 'deploy' ? 'deploy-failure'
          : stageType === 'test' ? 'test-failure'
          : stageType === 'scan' ? 'security'
          : stageType === 'build' ? 'build-failure'
          : 'build-failure'
        const severity = (stageType === 'deploy' || stageType === 'scan') ? 'high' : 'medium'
        createdIncident = createIncident({
          title: `Pipeline failed: ${run.pipelineName} on ${run.branch}`,
          severity,
          status: 'open',
          category,
          source: run.pipelineName,
          runId: id,
          repo: run.repoFullName,
          branch: run.branch,
          commit: run.commit,
          author: run.author,
        })
      }
    } catch (error) {
      console.error('[audit] Deployment record creation failed', error)
      recordAuditBestEffort('runner', 'deployment.record', 'failed', `run=${id};reason=record_creation_failed`, req)
    }
  }

  // Fire notifications for terminal transitions only once per run transition.
  // Pipelines with their own notification settings are notified by the run status listener instead.
  if (run.status !== runStatus) {
    const emails = recipientsFromSettings()
    const ownNotifications = Boolean(loadPipelines().find(p => p.id === run.pipelineId)?.notifications)
    if (runStatus === 'failed') {
      const failedStage = run.stages.find(s => s.status === 'failed')
      const errText = failedStage?.logs?.slice(-1)[0] ?? `Stage "${failedStage?.name ?? 'unknown'}" failed`
      if (!ownNotifications) notifyBuildFailed({
        pipeline: run.pipelineName,
        repo: run.repoFullName,
        branch: run.branch,
        commit: run.commit,
        author: run.author,
        error: errText,
        runUrl: `/runs/${id}`,
        emails,
      }).catch(() => {})

      if (failedStage?.type === 'deploy' && failedStage.environment) {
        notifyDeployFailed({
          pipeline: run.pipelineName,
          environment: failedStage.environment,
          repo: run.repoFullName,
          emails,
        }).catch(() => {})
      }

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

    if (runStatus === 'success' && !ownNotifications) {
      notifyBuildSucceeded({
        pipeline: run.pipelineName,
        repo: run.repoFullName,
        branch: run.branch,
        commit: run.commit,
        author: run.author,
        durationMs: updated.durationMs ?? 0,
        emails,
      }).catch(() => {})
    }
  }

  // Sync pipeline lastRunStatus
  const pipelines = loadPipelines()
  const pIdx = pipelines.findIndex(p => p.id === updated.pipelineId)
  if (pIdx !== -1 && pipelines[pIdx].lastRunId === id) {
    pipelines[pIdx].lastRunStatus = runStatus
    pipelines[pIdx].updatedAt = now
    savePipelines(pipelines)
  }

  // Auto-create deployment record when a deploy stage succeeds
  const completedStage = run.stages[stageIdx]
  if (
    body.status === 'success' &&
    completedStage.type === 'deploy' &&
    completedStage.environment
  ) {
    try {
      const report = parseDeployReport(body.deployment)
      // Parse k8sNamespace from manifest YAML if not provided by runner
      let k8sNamespace = body.k8sNamespace ?? report?.namespace
      if (!k8sNamespace && completedStage.manifest) {
        const match = completedStage.manifest.match(/^\s*namespace:\s*(\S+)/m)
        if (match) k8sNamespace = match[1]
      }
      const deployment = addDeployment({
        runId: id,
        pipelineName: run.pipelineName,
        repoFullName: run.repoFullName,
        environment: completedStage.environment,
        version: run.commit.slice(0, 7),
        commit: run.commitSha ?? run.checkoutSha ?? run.commit,
        author: run.author,
        status: 'healthy',
        healthGatePassed: true,
        rolledBack: false,
        deployedAt: now,
        finishedAt: body.finishedAt ?? now,
        ...(body.durationMs !== undefined && { durationMs: body.durationMs }),
        ...(body.image ? { image: body.image } : {}),
        ...deploymentFields(run, completedStage, report),
        ...(k8sNamespace ? { k8sNamespace } : {}),
      })
      recordAuditBestEffort('runner', 'deployment.complete', 'succeeded',
        `deployment=${deployment.id};run=${id};environment=${completedStage.environment};tool=${deployment.deployTool ?? 'kubectl'};image=${deployment.image ?? 'unknown'}`, req)
      const replaced = run.promotion?.kind === 'rollback' ? run.promotion.replacesDeploymentId : undefined
      if (replaced) {
        updateDeployment(replaced, {
          status: 'rolled_back',
          rolledBack: true,
          rollbackReason: run.promotion?.reason || `Rolled back to deployment ${run.promotion?.sourceDeploymentId} by run ${id}`,
        })
        recordAuditBestEffort('runner', 'deployment.rollback.complete', 'succeeded',
          `deployment=${replaced};restored=${run.promotion?.sourceDeploymentId};run=${id};new_deployment=${deployment.id}`, req)
      }
    } catch { /* non-fatal */ }
  }

  // A progressive deploy that reached the cluster but failed analysis is recorded too, as a failure/rollback (DORA).
  if (body.status === 'failed' && completedStage.type === 'deploy' && completedStage.environment) {
    try {
      const report = parseDeployReport(body.deployment)
      if (report?.progressive) {
        const deployment = addDeployment({
          runId: id,
          pipelineName: run.pipelineName,
          repoFullName: run.repoFullName,
          environment: completedStage.environment,
          version: run.commit.slice(0, 7),
          commit: run.commitSha ?? run.checkoutSha ?? run.commit,
          author: run.author,
          deployedAt: now,
          finishedAt: body.finishedAt ?? now,
          ...(body.durationMs !== undefined && { durationMs: body.durationMs }),
          ...deploymentFields(run, completedStage, report),
          ...failedDeploymentStatus(report.progressive),
        })
        recordAuditBestEffort('runner', 'deployment.progressive', 'failed',
          `deployment=${deployment.id};run=${id};environment=${completedStage.environment};strategy=${report.progressive.strategy};outcome=${report.progressive.outcome}`, req)
      }
    } catch { /* non-fatal */ }
  }

  return NextResponse.json({ ok: true, runStatus })
}
