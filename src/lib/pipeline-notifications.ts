// Per-pipeline notifications (success, failure, fixed, approval required), driven by run status changes.
import {
  loadPipelines, loadRuns, onRunStatusChange,
  type Pipeline, type PipelineNotifications, type PipelineRun,
} from '@/lib/data-store'
import { getSettings, type AppSettings } from '@/lib/settings-store'
import { sendEmail, sendSlack, sendTeam, type DeliveryResult } from '@/lib/notifier'
import { runUrl } from '@/lib/commit-status'

export type NotificationEvent = 'success' | 'failure' | 'fixed' | 'approval_required'

export interface NotificationSenders {
  slack(text: string): Promise<DeliveryResult>
  teams(text: string): Promise<DeliveryResult>
  email(to: string[], subject: string, body: string): Promise<DeliveryResult>
}

export interface NotifierDeps {
  pipelines(): Pipeline[]
  runs(): PipelineRun[]
  settings(): Pick<AppSettings, 'publicUrl' | 'alertRecipients'>
  senders: NotificationSenders
}

export const NOTIFICATION_DEFAULTS: Required<Omit<PipelineNotifications, 'channels' | 'emails'>> = {
  onSuccess: false, onFailure: true, onFixed: true, onApprovalRequired: true,
}

/** The most recent finished (success/failed) run of the same pipeline and branch that started before this one. */
export function previousFinishedRun(run: PipelineRun, runs: PipelineRun[]): PipelineRun | undefined {
  return runs
    .filter(r => r.id !== run.id && r.pipelineId === run.pipelineId && r.branch === run.branch
      && (r.status === 'success' || r.status === 'failed') && r.startedAt < run.startedAt)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
}

export function notificationEvent(run: PipelineRun, cfg: PipelineNotifications, runs: PipelineRun[]): NotificationEvent | null {
  const flags = { ...NOTIFICATION_DEFAULTS, ...Object.fromEntries(Object.entries(cfg).filter(([, v]) => v !== undefined)) }
  if (run.status === 'awaiting_approval') return flags.onApprovalRequired ? 'approval_required' : null
  if (run.status === 'failed') return flags.onFailure ? 'failure' : null
  if (run.status === 'success') {
    if (flags.onFixed && previousFinishedRun(run, runs)?.status === 'failed') return 'fixed'
    return flags.onSuccess ? 'success' : null
  }
  return null
}

const TITLES: Record<NotificationEvent, string> = {
  success: 'succeeded', failure: 'failed', fixed: 'is fixed', approval_required: 'is waiting for approval',
}

/** Message built from run metadata only — never logs or variables, so no secret values can leak. */
export function notificationMessage(event: NotificationEvent, run: PipelineRun, link: string | undefined): { subject: string; text: string } {
  const subject = `[VynCICD] ${run.pipelineName} ${TITLES[event]} on ${run.branch}`
  const lines = [
    `Pipeline "${run.pipelineName}" ${TITLES[event]}.`,
    `Repository: ${run.repoFullName}`,
    `Branch: ${run.branch}${run.pullRequest ? ` (pull request #${run.pullRequest.number} → ${run.pullRequest.targetBranch})` : ''}`,
    `Commit: ${run.commit}${run.author ? ` by ${run.author}` : ''}`,
    `Trigger: ${run.trigger}`,
  ]
  if (event === 'failure') {
    const failed = run.stages.find(s => s.status === 'failed')
    if (failed) lines.push(`Failed stage: ${failed.name}`)
  }
  if (event === 'approval_required') {
    const gate = run.stages.find(s => s.approval?.status === 'pending')
    if (gate) lines.push(`Stage: ${gate.name}${gate.environment ? ` → ${gate.environment}` : ''}`, `Reason: ${gate.approval?.reason ?? 'approval required'}`)
  }
  if (link) lines.push(`Open run: ${link}`)
  return { subject, text: lines.join('\n') }
}

function splitEmails(value: string): string[] {
  return value.split(/[,\s]+/).map(e => e.trim().toLowerCase()).filter(e => e.includes('@'))
}

export function createPipelineNotifier(deps: NotifierDeps) {
  const sent = new Set<string>()
  return async function notify(run: PipelineRun): Promise<{ event: NotificationEvent; results: Record<string, DeliveryResult> } | null> {
    const pipeline = deps.pipelines().find(p => p.id === run.pipelineId)
    const cfg = pipeline?.notifications
    if (!cfg) return null
    const event = notificationEvent(run, cfg, deps.runs())
    if (!event) return null
    const gate = run.stages.find(s => s.approval?.status === 'pending')
    const key = `${run.id}:${run.status}${event === 'approval_required' ? `:${gate?.name ?? ''}` : ''}`
    if (sent.has(key)) return null
    sent.add(key)
    if (sent.size > 5000) sent.delete(sent.values().next().value as string)

    const settings = deps.settings()
    const { subject, text } = notificationMessage(event, run, runUrl(settings, run.id))
    const results: Record<string, DeliveryResult> = {}
    const channels = new Set(cfg.channels)
    if (channels.has('slack')) results.slack = await deps.senders.slack(text)
    if (channels.has('teams')) results.teams = await deps.senders.teams(text)
    const recipients = new Set<string>()
    if (channels.has('email')) {
      for (const e of cfg.emails?.length ? cfg.emails : splitEmails(settings.alertRecipients ?? '')) recipients.add(e)
      // Approval requests also go to the gate's approvers (listed emails and approver-team members).
      if (event === 'approval_required') for (const e of gate?.approval?.approvers ?? []) recipients.add(e.toLowerCase())
    }
    if (recipients.size) results.email = await deps.senders.email(Array.from(recipients), subject, text)
    return { event, results }
  }
}

let registered = false

/** Registers the notifier as a run status listener (called once from instrumentation). */
export function registerPipelineNotifications(): void {
  if (registered) return
  registered = true
  const notify = createPipelineNotifier({
    pipelines: loadPipelines,
    runs: loadRuns,
    settings: getSettings,
    senders: { slack: sendSlack, teams: sendTeam, email: sendEmail },
  })
  onRunStatusChange(run => {
    notify(run).catch(error => console.error('[notifications] delivery failed', error instanceof Error ? error.message : 'unknown error'))
  })
}
