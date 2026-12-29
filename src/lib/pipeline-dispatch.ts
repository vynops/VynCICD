import { addRun, loadEnvironments, updateRun, type Pipeline, type PipelineRun, type PipelineStage, type StageRun } from '@/lib/data-store'
import type { AppSettings } from '@/lib/settings-store'
import { triggerJenkinsJob } from '@/lib/jenkins'
import { syncArgoApplication } from '@/lib/argocd'
import { pickDeployFields } from '@/lib/deploy-spec'
import { isDagStages, stageGraphProblems } from '@/lib/stage-graph'
import { resolvePipelineDefinition, type ResolvedDefinition } from '@/lib/pipeline-source'
import { deployStageProblems } from '@/lib/clusters'
import { pickSupplyChainFields } from '@/lib/supply-chain'

export type RunContext = Pick<PipelineRun,
  'repoFullName' | 'branch' | 'commit' | 'commitSha' | 'commitMessage' | 'author' | 'authorEmail' | 'trigger' | 'cloneUrl' | 'provider'>
  & Partial<Pick<PipelineRun, 'pullRequest' | 'untrusted'>>

const UNTRUSTED_DEPLOY_LOG = 'Skipped: deploy stages never run for pull requests from forks (untrusted code).'

export interface StartOptions {
  /** Repository definition already resolved by the caller (e.g. to check protected environments first). */
  definition?: ResolvedDefinition
}

const RUNNABLE = new Set<PipelineStage['type']>(['run', 'test', 'build'])

/** Fetch the repository definition for a run at the exact commit when known, else at the branch head. */
export function resolveRunDefinition(pipeline: Pipeline, context: Pick<RunContext, 'repoFullName' | 'branch' | 'commitSha'>, settings: AppSettings) {
  return resolvePipelineDefinition(pipeline, {
    repoFullName: context.repoFullName,
    ref: context.commitSha || context.branch,
    environments: loadEnvironments().map(e => e.name),
  }, settings)
}

/** Create a run for the pipeline and hand it to its execution engine.
 *  Native runs stay pending for the runner; Jenkins and Argo CD runs are dispatched here. */
export async function startPipelineRun(pipeline: Pipeline, context: RunContext, settings: AppSettings, options: StartOptions = {}): Promise<PipelineRun> {
  const mode = pipeline.executionMode ?? 'native'
  const fromRepo = mode === 'native' && pipeline.definitionSource === 'repo'
  let source: PipelineStage[] = pipeline.stages
  let executor = pipeline.executor
  let definitionError: string | undefined
  let definitionRunsOn: string[] = []
  let definitionSha: string | undefined

  if (fromRepo) {
    const definition = options.definition ?? await resolveRunDefinition(pipeline, context, settings)
    if (!definition.ok) definitionError = definition.error
    else {
      source = definition.stages
      executor = definition.executor ?? executor
      definitionRunsOn = definition.runsOn ?? []
      definitionSha = definition.sha
    }
  }
  if (mode === 'native' && !definitionError) {
    const problems = stageGraphProblems(source)
    if (problems.length) definitionError = `Invalid stage graph: ${problems.join(' ')}`
    else if (fromRepo) {
      const deploy = deployStageProblems(source, loadEnvironments())
      if (deploy.length) definitionError = `Pipeline file ${pipeline.definitionPath || '.vyncicd.yml'}: ${deploy.join(' ')}`
    }
  }

  const dag = mode === 'native' && isDagStages(source)
  const stages: StageRun[] = definitionError ? [] : source.map(s => {
    const stageExecutor = RUNNABLE.has(s.type) ? s.executor ?? executor : undefined
    return {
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
      ...pickDeployFields(s),
      status: 'pending',
      logs: [],
      retries: 0,
      ...(dag ? { dependsOn: [...(s.dependsOn ?? [])] } : {}),
      ...(s.artifacts ? { artifacts: s.artifacts } : {}),
      ...(s.cache ? { cache: s.cache } : {}),
      ...(s.reports ? { reports: s.reports } : {}),
      ...(s.type === 'build' ? pickSupplyChainFields(s) : {}),
      ...(stageExecutor === 'kubernetes' ? { executor: 'kubernetes' as const } : {}),
      ...(context.untrusted && s.type === 'deploy' ? { status: 'skipped' as const, logs: [UNTRUSTED_DEPLOY_LOG] } : {}),
    }
  })

  const runsOn = Array.from(new Set([
    ...(pipeline.runsOn ?? []),
    ...definitionRunsOn,
    ...source.flatMap(s => s.runsOn ?? []),
    ...(stages.some(s => s.executor === 'kubernetes') ? ['kubernetes'] : []),
  ])).sort()

  const now = new Date().toISOString()
  const run = addRun({
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    ...context,
    status: definitionError ? 'failed' : 'pending',
    stages,
    startedAt: now,
    executionMode: mode,
    ...(fromRepo ? { definitionSource: 'repo' as const, definitionPath: pipeline.definitionPath || '.vyncicd.yml' } : {}),
    ...(definitionSha && !context.commitSha ? { checkoutSha: definitionSha } : {}),
    ...(mode === 'native' && runsOn.length ? { runsOn } : {}),
    ...(definitionError ? { error: definitionError, finishedAt: now, durationMs: 0 } : {}),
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
