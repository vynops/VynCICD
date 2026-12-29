import { addRun, loadEnvironments, updateRun, type Pipeline, type PipelineRun, type PipelineStage, type StageRun } from '@/lib/data-store'
import type { AppSettings } from '@/lib/settings-store'
import { triggerJenkinsJob } from '@/lib/jenkins'
import { syncArgoApplication } from '@/lib/argocd'
import { pickDeployFields } from '@/lib/deploy-spec'
import { isDagStages, stageGraphProblems } from '@/lib/stage-graph'
import { resolvePipelineDefinition, type ResolvedDefinition } from '@/lib/pipeline-source'
import { deployStageProblems } from '@/lib/clusters'
import { pickSupplyChainFields } from '@/lib/supply-chain'
import { pipelineUsesTemplates, resolveUiPipeline } from '@/lib/pipeline-spec'
import { loadTemplates } from '@/lib/template-store'

export type RunContext = Pick<PipelineRun,
  'repoFullName' | 'branch' | 'commit' | 'commitSha' | 'commitMessage' | 'author' | 'authorEmail' | 'trigger' | 'cloneUrl' | 'provider'>
  & Partial<Pick<PipelineRun, 'pullRequest' | 'untrusted'>>

const UNTRUSTED_DEPLOY_LOG = 'Skipped: deploy stages never run for pull requests from forks (untrusted code).'

export interface StartOptions {
  /** Repository definition already resolved by the caller (e.g. to check protected environments first). */
  definition?: ResolvedDefinition
}

const RUNNABLE = new Set<PipelineStage['type']>(['run', 'test', 'build'])

/** Fetch the repository definition for a run at the exact commit when known, else at the branch head.
 *  UI-defined pipelines that use templates are expanded here as well, so callers check the resolved stages. */
export async function resolveRunDefinition(pipeline: Pipeline, context: Pick<RunContext, 'repoFullName' | 'branch' | 'commitSha'>, settings: AppSettings): Promise<ResolvedDefinition> {
  const environments = loadEnvironments().map(e => e.name)
  const templates = loadTemplates()
  if (pipeline.definitionSource !== 'repo' && pipelineUsesTemplates(pipeline)) {
    const ref = context.commitSha || context.branch
    const spec = resolveUiPipeline(pipeline, { environments, templates })
    if (!spec.ok) {
      return { ok: false, path: 'pipeline', ref, errors: spec.errors,
        error: `Invalid templated pipeline: ${spec.errors.map(e => e.message).join(' ')}` }
    }
    return { ok: true, path: 'pipeline', ref, stages: spec.stages,
      ...(spec.runsOn ? { runsOn: spec.runsOn } : {}), ...(spec.executor ? { executor: spec.executor } : {}),
      ...(spec.templates ? { templates: spec.templates } : {}), ...(spec.warnings ? { warnings: spec.warnings } : {}) }
  }
  return resolvePipelineDefinition(pipeline, {
    repoFullName: context.repoFullName,
    ref: context.commitSha || context.branch,
    environments,
    templates,
  }, settings)
}

/** True when run creation must resolve a definition (repository file or templates) before building stages. */
export function needsDefinition(pipeline: Pipeline): boolean {
  return (pipeline.executionMode ?? 'native') === 'native' && (pipeline.definitionSource === 'repo' || pipelineUsesTemplates(pipeline))
}

/** Create a run for the pipeline and hand it to its execution engine.
 *  Native runs stay pending for the runner; Jenkins and Argo CD runs are dispatched here. */
export async function startPipelineRun(pipeline: Pipeline, context: RunContext, settings: AppSettings, options: StartOptions = {}): Promise<PipelineRun> {
  const mode = pipeline.executionMode ?? 'native'
  const fromRepo = mode === 'native' && pipeline.definitionSource === 'repo'
  const resolve = needsDefinition(pipeline)
  let source: PipelineStage[] = pipeline.stages
  let executor = pipeline.executor
  let definitionError: string | undefined
  let definitionRunsOn: string[] = []
  let definitionSha: string | undefined
  let templates: string[] | undefined

  if (resolve) {
    const definition = options.definition ?? await resolveRunDefinition(pipeline, context, settings)
    if (!definition.ok) definitionError = definition.error
    else {
      source = definition.stages
      executor = definition.executor ?? executor
      definitionRunsOn = definition.runsOn ?? []
      definitionSha = definition.sha
      templates = definition.templates
    }
  }
  if (mode === 'native' && !definitionError) {
    const problems = stageGraphProblems(source)
    if (problems.length) definitionError = `Invalid stage graph: ${problems.join(' ')}`
    else if (resolve) {
      const deploy = deployStageProblems(source, loadEnvironments())
      if (deploy.length) definitionError = `${fromRepo ? `Pipeline file ${pipeline.definitionPath || '.vyncicd.yml'}` : 'Templated pipeline'}: ${deploy.join(' ')}`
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
    ...(templates?.length ? { templates } : {}),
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
