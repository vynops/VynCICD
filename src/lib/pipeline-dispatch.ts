import { addRun, updateRun, type Pipeline, type PipelineRun, type StageRun } from '@/lib/data-store'
import type { AppSettings } from '@/lib/settings-store'
import { triggerJenkinsJob } from '@/lib/jenkins'
import { syncArgoApplication } from '@/lib/argocd'

export type RunContext = Pick<PipelineRun,
  'repoFullName' | 'branch' | 'commit' | 'commitSha' | 'commitMessage' | 'author' | 'authorEmail' | 'trigger' | 'cloneUrl' | 'provider'>
  & Partial<Pick<PipelineRun, 'pullRequest' | 'untrusted'>>

const UNTRUSTED_DEPLOY_LOG = 'Skipped: deploy stages never run for pull requests from forks (untrusted code).'

/** Create a run for the pipeline and hand it to its execution engine.
 *  Native runs stay pending for the runner; Jenkins and Argo CD runs are dispatched here. */
export async function startPipelineRun(pipeline: Pipeline, context: RunContext, settings: AppSettings): Promise<PipelineRun> {
  const mode = pipeline.executionMode ?? 'native'
  const stages: StageRun[] = pipeline.stages.map(s => ({
    name: s.name,
    type: s.type,
    run: s.run,
    image: s.image,
    manifest: s.manifest,
    environment: s.environment,
    clusterName: s.clusterName,
    timeoutMinutes: s.timeoutMinutes ?? settings.defaultTimeoutMinutes,
    retryCount: s.retryCount ?? settings.defaultRetryCount,
    allowFailure: s.allowFailure,
    status: 'pending',
    logs: [],
    retries: 0,
    ...(context.untrusted && s.type === 'deploy' ? { status: 'skipped' as const, logs: [UNTRUSTED_DEPLOY_LOG] } : {}),
  }))

  const run = addRun({
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    ...context,
    status: 'pending',
    stages,
    startedAt: new Date().toISOString(),
    executionMode: mode,
    ...(mode === 'argocd' ? { argoCdApplication: pipeline.argoCdApplication, argoCdUrl: settings.argoCdUrl } : {}),
  })

  if (mode === 'jenkinsfile') {
    try {
      const { queueUrl } = await triggerJenkinsJob(pipeline.jenkinsJob!, pipeline.jenkinsParameters ?? {})
      updateRun(run.id, { jenkinsQueueUrl: queueUrl })
    } catch (error) {
      updateRun(run.id, { status: 'failed', error: error instanceof Error ? error.message : 'Jenkins trigger failed.' })
    }
  }

  if (mode === 'argocd') {
    try {
      await syncArgoApplication(pipeline.argoCdApplication!, pipeline.argoCdProject)
      updateRun(run.id, { status: 'running' })
    } catch (error) {
      updateRun(run.id, { status: 'failed', error: error instanceof Error ? error.message : 'Argo CD sync failed.' })
    }
  }

  return updateRun(run.id, {}) ?? run
}
