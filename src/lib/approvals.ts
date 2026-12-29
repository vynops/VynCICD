import type { Environment, PipelineRun, StageApproval, StageRun } from '@/lib/data-store'
import { isDagStages, transitiveDependencyIndices } from '@/lib/stage-graph'
import { teamEmails, type TeamRef } from '@/lib/access'

interface Approver { email: string; role: 'admin' | 'editor' | 'viewer' }

/**
 * Why a stage must be approved before it runs, or null when it may run directly.
 * Manual stages always gate. Deploy stages gate when the environment requires approval,
 * or when a protected environment is reached by an automated trigger (manual triggers
 * to protected environments are already restricted to admins).
 */
export function approvalReason(stage: StageRun, trigger: PipelineRun['trigger'], envs: Environment[]): string | null {
  if (stage.type === 'manual') return 'Manual approval stage'
  if (stage.type !== 'deploy' || !stage.environment) return null
  const env = envs.find(e => e.name === stage.environment)
  if (!env) return null
  if (env.requiresApproval) return `Environment "${env.name}" requires approval`
  if (env.protected && trigger !== 'manual') return `Protected environment "${env.name}" reached by ${trigger} trigger`
  return null
}

/** Approvers for the stage's environment: listed emails plus members of approver teams; empty when admins decide. */
export function stageApprovers(stage: StageRun, envs: Environment[], teams: TeamRef[] = []): string[] {
  if (stage.type !== 'deploy' || !stage.environment) return []
  const env = envs.find(e => e.name === stage.environment)
  if (!env?.requiresApproval) return []
  const listed = [...(env.approvers ?? []), ...teamEmails(env.approverTeams, teams)]
  return Array.from(new Set(listed.map(a => a.trim().toLowerCase()).filter(Boolean)))
}

export function canApprove(user: Approver, stage: StageRun, envs: Environment[], teams: TeamRef[] = []): boolean {
  const approvers = stageApprovers(stage, envs, teams)
  if (approvers.length) return approvers.includes(user.email.trim().toLowerCase())
  return user.role === 'admin'
}

export function pendingApproval(reason: string, approvers: string[]): StageApproval {
  return { status: 'pending', reason, approvers, requestedAt: new Date().toISOString() }
}

/** The stage currently waiting for a decision, if any. */
export function stageAwaitingApproval(run: PipelineRun): StageRun | undefined {
  return run.stages.find(s => s.approval?.status === 'pending')
}

/** True when the stage needs no approval or has been approved. */
export function gateSatisfied(stage: StageRun, trigger: PipelineRun['trigger'], envs: Environment[]): boolean {
  return stage.approval?.status === 'approved' || approvalReason(stage, trigger, envs) === null
}

/** Stage counts as done for later stages. Deploys skipped on fork pull request runs never ran, so their gate does not apply. */
function stageClear(run: PipelineRun, s: StageRun, envs: Environment[]): boolean {
  if (s.status === 'skipped' && run.untrusted === true && s.type === 'deploy') return true
  return (s.status === 'success' || s.status === 'skipped') && gateSatisfied(s, run.trigger, envs)
}

/** Every stage before `idx` finished cleanly and passed its gate, so stage `idx` may start.
 *  On DAG runs (stages carry `dependsOn`) this applies to the stage's transitive dependencies instead. */
export function earlierStagesClear(run: PipelineRun, idx: number, envs: Environment[]): boolean {
  if (isDagStages(run.stages)) {
    return transitiveDependencyIndices(run.stages, idx).every(i => !!run.stages[i] && stageClear(run, run.stages[i], envs))
  }
  return run.stages.slice(0, idx).every(s => stageClear(run, s, envs))
}

/** DAG rules: independent branches keep running while another branch waits for approval; a stage
 *  may only start once all of its transitive dependencies are done and gate-satisfied. */
function dagStageUpdateProblem(run: PipelineRun, idx: number, status: StageRun['status'], envs: Environment[]): string | null {
  const stage = run.stages[idx]
  const anyFailed = run.stages.some(s => s.status === 'failed')
  if (run.status === 'cancelled' || run.status === 'success') return 'run_not_active'
  if (run.status === 'failed' && !(status === 'skipped' && anyFailed) && !(status === 'pending' && stage.status === 'failed')) {
    return 'run_not_active'
  }
  if (status === 'running') return earlierStagesClear(run, idx, envs) ? null : 'earlier_stages_incomplete'
  if (status === 'pending') return stage.status === 'failed' || stage.status === 'running' ? null : 'invalid_transition'
  if (status === 'skipped') return stage.status === 'running' || anyFailed ? null : 'invalid_transition'
  return stage.status === 'running' ? null : 'stage_not_running'
}

/** Run status derived from stage statuses after a stage update. Linear runs keep the original rules. */
export function deriveRunStatus(run: PipelineRun): PipelineRun['status'] {
  const statuses = run.stages.map(s => s.status)
  if (isDagStages(run.stages)) {
    if (statuses.every(s => s === 'pending')) return run.stages.some(s => s.approval?.status === 'pending') ? 'awaiting_approval' : 'pending'
    const running = statuses.includes('running')
    if (statuses.includes('failed') && !running) return 'failed'
    if (statuses.includes('cancelled') && !running) return 'cancelled'
    if (run.stages.some(s => s.status === 'pending' && s.approval?.status === 'pending')) return 'awaiting_approval'
    if (running) return 'running'
    if (statuses.every(s => s === 'success' || s === 'skipped')) return 'success'
    return 'running'
  }
  let runStatus: PipelineRun['status'] = run.status
  if (statuses.every(s => s === 'pending')) runStatus = 'pending'
  else if (statuses.some(s => s === 'running')) runStatus = 'running'
  else if (statuses.some(s => s === 'failed')) runStatus = 'failed'
  else if (statuses.every(s => s === 'success' || s === 'skipped')) runStatus = 'success'
  else if (statuses.some(s => s === 'running' || s === 'pending')) runStatus = 'running'
  return runStatus
}

/**
 * Why a runner stage update is not a legal transition, or null when it is. Mirrors the runner's own flow:
 * stages start in order; results only follow `running`; `pending` only re-queues a retry; `skipped` either
 * finishes a running stage (allowFailure/scan skip) or marks stages after a failure.
 */
export function stageUpdateProblem(run: PipelineRun, idx: number, status: StageRun['status'], envs: Environment[]): string | null {
  if (isDagStages(run.stages)) return dagStageUpdateProblem(run, idx, status, envs)
  const stage = run.stages[idx]
  const earlierFailed = run.stages.slice(0, idx).some(s => s.status === 'failed')
  if (run.status === 'awaiting_approval' || run.status === 'cancelled' || run.status === 'success') return 'run_not_active'
  if (run.status === 'failed' && !(status === 'skipped' && earlierFailed) && !(status === 'pending' && stage.status === 'failed')) {
    return 'run_not_active'
  }
  if (status === 'running') return earlierStagesClear(run, idx, envs) ? null : 'earlier_stages_incomplete'
  if (status === 'pending') return stage.status === 'failed' || stage.status === 'running' ? null : 'invalid_transition'
  if (status === 'skipped') return stage.status === 'running' || earlierFailed ? null : 'invalid_transition'
  return stage.status === 'running' ? null : 'stage_not_running'
}
