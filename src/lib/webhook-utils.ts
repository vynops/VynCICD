import {
  loadPipelines,
  loadRepos,
  saveRepos,
  savePipelines,
  type GitProvider,
} from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { startPipelineRun } from '@/lib/pipeline-dispatch'
import { pipelineMatchesEvent, type ParsedWebhook, type TriggerEvent } from '@/lib/trigger-filters'

export interface PushPayload {
  fullName: string
  branch: string
  commit: string
  commitMessage: string
  author: string
  authorEmail: string
  provider: GitProvider
}

/** Find matching repo + pipelines, create and dispatch runs. Returns run IDs created. */
export async function processWebhookPush(payload: PushPayload, req?: Request): Promise<string[]> {
  const { fullName, branch, commit, commitMessage, author, authorEmail, provider } = payload
  return processWebhookEvent({
    kind: 'push', provider, fullName, ref: branch, commit, commitMessage, author, authorEmail, changedFiles: null,
  }, req)
}

/** Parse result from a provider route: start runs for an event, or acknowledge a skipped delivery. */
export async function respondToWebhook(parsed: ParsedWebhook, req?: Request): Promise<Response> {
  if ('skip' in parsed) return Response.json({ ok: true, skipped: parsed.skip })
  const { event } = parsed
  const created = await processWebhookEvent(event, req)
  if (created.length === 0) return Response.json({ ok: true, message: 'no matching pipelines', fullName: event.fullName, branch: event.ref })
  return Response.json({ ok: true, runs: created }, { status: 201 })
}

/** Start runs for every enabled pipeline of the repository whose trigger filters match the event. */
export async function processWebhookEvent(event: TriggerEvent, req?: Request): Promise<string[]> {
  const { fullName, ref: branch, commit, commitMessage, author, authorEmail, provider } = event

  const repos = loadRepos()
  const repo = repos.find(r => r.fullName === fullName)

  const pipelines = loadPipelines()
  const triggered = pipelines.filter(p => {
    if (repo && p.repoId !== repo.id) return false
    if (!repo && p.repoFullName !== fullName) return false
    return pipelineMatchesEvent(p, event)
  })

  if (triggered.length === 0) return []

  const created: string[] = []
  const now = new Date().toISOString()
  const cloneUrl = repo?.cloneUrl
  const settings = getSettings()

  for (const pipeline of triggered) {
    if (pipeline.executionMode === 'argocd' && !pipeline.argoCdApplication?.trim()) {
      recordAuditBestEffort(`webhook:${provider}`, 'pipeline.run.trigger', 'failed',
        `pipeline=${pipeline.id};reason=argocd_application_missing`, req)
      continue
    }
    if (event.untrusted && (pipeline.executionMode ?? 'native') !== 'native') {
      // Jenkins jobs and Argo CD syncs run with server-side credentials; never start them for fork code.
      recordAuditBestEffort(`webhook:${provider}`, 'pipeline.run.trigger', 'denied',
        `pipeline=${pipeline.id};reason=untrusted_pull_request;mode=${pipeline.executionMode}`, req)
      continue
    }

    const run = await startPipelineRun(pipeline, {
      repoFullName: fullName,
      branch,
      commit: commit.slice(0, 8),
      ...(/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit) ? { commitSha: commit } : {}),
      commitMessage: commitMessage.slice(0, 200),
      author,
      authorEmail,
      trigger: event.kind,
      cloneUrl,
      provider,
      ...(event.pullRequest ? { pullRequest: event.pullRequest } : {}),
      ...(event.untrusted ? { untrusted: true } : {}),
    }, settings)

    const idx = pipelines.findIndex(p => p.id === pipeline.id)
    if (idx !== -1) {
      pipelines[idx].lastRunId = run.id
      pipelines[idx].lastRunStatus = run.status
      pipelines[idx].lastRunAt = now
      pipelines[idx].updatedAt = now
    }

    created.push(run.id)
    const mode = pipeline.executionMode ?? 'native'
    recordAuditBestEffort(`webhook:${provider}`, 'pipeline.run.trigger', run.status === 'failed' ? 'failed' : 'succeeded',
      `pipeline=${pipeline.id};run=${run.id};mode=${mode};trigger=${event.kind};branch=${branch};commit=${commit.slice(0, 8)};status=${run.status}${event.pullRequest ? `;pr=${event.pullRequest.number}` : ''}${event.untrusted ? ';untrusted=true' : ''}`, req)
    console.log(`[webhook:${provider}] pipeline=${pipeline.name} run=${run.id} mode=${mode} branch=${branch} commit=${commit.slice(0, 8)}`)
  }

  savePipelines(pipelines)

  // Mark repo webhook as active on first successful push
  if (created.length > 0 && repo && !repo.webhookActive) {
    const allRepos = loadRepos()
    const idx = allRepos.findIndex(r => r.id === repo.id)
    if (idx !== -1) {
      allRepos[idx].webhookActive = true
      saveRepos(allRepos)
    }
  }

  return created
}
