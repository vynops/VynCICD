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

  const repos = loadRepos()
  const repo = repos.find(r => r.fullName === fullName)

  const pipelines = loadPipelines()
  const triggered = pipelines.filter(p => {
    if (!p.enabled) return false
    if (!p.triggerOn.includes('push')) return false
    if (repo && p.repoId !== repo.id) return false
    if (!repo && p.repoFullName !== fullName) return false
    if (p.branch === '**' || p.branch === '*' || p.branch === branch) return true
    return false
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

    const run = await startPipelineRun(pipeline, {
      repoFullName: fullName,
      branch,
      commit: commit.slice(0, 8),
      ...(/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit) ? { commitSha: commit } : {}),
      commitMessage: commitMessage.slice(0, 200),
      author,
      authorEmail,
      trigger: 'push',
      cloneUrl,
      provider,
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
      `pipeline=${pipeline.id};run=${run.id};mode=${mode};branch=${branch};commit=${commit.slice(0, 8)};status=${run.status}`, req)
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
