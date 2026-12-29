import type { PipelineRun } from '@/lib/data-store'
import type { AppSettings } from '@/lib/settings-store'

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>
type Phase = 'pending' | 'running' | 'success' | 'failure' | 'cancelled'

export interface StatusRequest { url: string; init: RequestInit }

const CONTEXT = 'vyncicd'

export function statusPhase(status: PipelineRun['status']): Phase | null {
  if (status === 'pending' || status === 'awaiting_approval') return 'pending'
  if (status === 'running') return 'running'
  if (status === 'success') return 'success'
  if (status === 'failed') return 'failure'
  if (status === 'cancelled') return 'cancelled'
  return null
}

function description(run: PipelineRun, phase: Phase): string {
  const text = run.status === 'awaiting_approval' ? 'Waiting for deployment approval'
    : phase === 'pending' ? 'Queued' : phase === 'running' ? 'Running'
    : phase === 'success' ? 'Pipeline succeeded' : phase === 'failure' ? 'Pipeline failed' : 'Pipeline cancelled'
  return `${run.pipelineName}: ${text}`.slice(0, 140)
}

export function runUrl(settings: Pick<AppSettings, 'publicUrl'>, runId: string): string | undefined {
  const base = (settings.publicUrl || process.env.VYNCICD_PUBLIC_URL || '').trim().replace(/\/+$/, '')
  return /^https?:\/\//i.test(base) ? `${base}/runs?runId=${encodeURIComponent(runId)}` : undefined
}

/** Build the provider API call that reports a run's state on its commit, or null when it cannot be reported. */
export function buildStatusRequest(run: PipelineRun, settings: AppSettings): StatusRequest | null {
  const phase = statusPhase(run.status)
  const sha = run.commitSha
  if (!phase || !sha || !run.provider || !/^[^/\s]+\/[^\s]+$/.test(run.repoFullName)) return null
  const target = runUrl(settings, run.id)
  const desc = description(run, phase)
  const context = `${CONTEXT}/${run.pipelineName}`.slice(0, 100)
  const json = { 'Content-Type': 'application/json', Accept: 'application/json' }
  const repoPath = run.repoFullName.split('/').map(encodeURIComponent).join('/')

  if (run.provider === 'github') {
    if (!settings.githubToken) return null
    const state = phase === 'running' ? 'pending' : phase === 'cancelled' ? 'error' : phase
    return {
      url: `https://api.github.com/repos/${repoPath}/statuses/${sha}`,
      init: { method: 'POST', headers: { ...json, Authorization: `Bearer ${settings.githubToken}`, 'X-GitHub-Api-Version': '2022-11-28' },
        body: JSON.stringify({ state, description: desc, context, ...(target ? { target_url: target } : {}) }) },
    }
  }
  if (run.provider === 'gitea') {
    if (!settings.giteaToken || !settings.giteaUrl) return null
    const state = phase === 'running' ? 'pending' : phase === 'cancelled' ? 'error' : phase
    return {
      url: `${settings.giteaUrl.replace(/\/+$/, '')}/api/v1/repos/${repoPath}/statuses/${sha}`,
      init: { method: 'POST', headers: { ...json, Authorization: `token ${settings.giteaToken}` },
        body: JSON.stringify({ state, description: desc, context, ...(target ? { target_url: target } : {}) }) },
    }
  }
  if (run.provider === 'gitlab') {
    if (!settings.gitlabToken) return null
    const state = phase === 'failure' ? 'failed' : phase === 'cancelled' ? 'canceled' : phase
    const params = new URLSearchParams({ state, name: context, description: desc, ...(target ? { target_url: target } : {}) })
    const base = (settings.gitlabUrl || 'https://gitlab.com').replace(/\/+$/, '')
    return {
      url: `${base}/api/v4/projects/${encodeURIComponent(run.repoFullName)}/statuses/${sha}?${params}`,
      init: { method: 'POST', headers: { Accept: 'application/json', 'PRIVATE-TOKEN': settings.gitlabToken } },
    }
  }
  if (run.provider === 'bitbucket') {
    // Bitbucket requires a link back to the build.
    if (!settings.bitbucketUsername || !settings.bitbucketAppPassword || !target) return null
    const state = phase === 'success' ? 'SUCCESSFUL' : phase === 'failure' ? 'FAILED' : phase === 'cancelled' ? 'STOPPED' : 'INPROGRESS'
    const auth = Buffer.from(`${settings.bitbucketUsername}:${settings.bitbucketAppPassword}`).toString('base64')
    return {
      url: `https://api.bitbucket.org/2.0/repositories/${repoPath}/commit/${sha}/statuses/build`,
      init: { method: 'POST', headers: { ...json, Authorization: `Basic ${auth}` },
        body: JSON.stringify({ state, key: context.slice(0, 40), name: context, url: target, description: desc }) },
    }
  }
  return null
}

const lastReported = new Map<string, string>()

/** Best-effort: report a run's state to its Git provider. Never throws and never logs credentials. */
export async function publishCommitStatus(run: PipelineRun, settings: AppSettings, fetchImpl: FetchLike = fetch as FetchLike): Promise<'sent' | 'skipped' | 'failed'> {
  if (!settings.commitStatusEnabled || run._demo) return 'skipped'
  const request = buildStatusRequest(run, settings)
  if (!request) return 'skipped'
  const key = `${run.id}:${run.status}`
  if (lastReported.get(run.id) === key) return 'skipped'
  lastReported.set(run.id, key)
  if (lastReported.size > 1000) lastReported.delete(lastReported.keys().next().value as string)
  try {
    const res = await fetchImpl(request.url, { ...request.init, signal: AbortSignal.timeout(10000) })
    if (!res.ok) {
      console.warn(`[commit-status] ${run.provider} rejected status for run=${run.id} http=${res.status}`)
      return 'failed'
    }
    return 'sent'
  } catch (error) {
    console.warn(`[commit-status] ${run.provider} status for run=${run.id} failed: ${error instanceof Error ? error.name : 'error'}`)
    return 'failed'
  }
}
