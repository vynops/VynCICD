import type { Environment, PipelineRun, StageApproval, StageRun } from '@/lib/data-store'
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

/** Every stage before `idx` finished cleanly and passed its gate, so stage `idx` may start. */
export function earlierStagesClear(run: PipelineRun, idx: number, envs: Environment[]): boolean {
  return run.stages.slice(0, idx).every(s => (s.status === 'success' || s.status === 'skipped') && gateSatisfied(s, run.trigger, envs))
}

/**
 * Why a runner stage update is not a legal transition, or null when it is. Mirrors the runner's own flow:
 * stages start in order; results only follow `running`; `pending` only re-queues a retry; `skipped` either
 * finishes a running stage (allowFailure/scan skip) or marks stages after a failure.
 */
export function stageUpdateProblem(run: PipelineRun, idx: number, status: StageRun['status'], envs: Environment[]): string | null {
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
