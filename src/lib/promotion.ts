import {
  addRun, loadDeployments, loadEnvironments, loadPipelines, loadRepos, loadRuns,
  type Deployment, type DeployDefinition, type Pipeline, type PipelineRun, type RunPromotion, type StageRun,
} from '@/lib/data-store'
import { approvalReason, pendingApproval, stageApprovers } from '@/lib/approvals'
import { deployStageProblems } from '@/lib/clusters'
import { deployDefinition, pickDeployFields } from '@/lib/deploy-spec'

export interface DeliveryActor { id: string; email: string; name: string }
export type DeliveryResult =
  | { ok: true; run: PipelineRun; source: Deployment; replaced?: Deployment; environment: string }
  | { ok: false; status: number; reason: string; error: string }

const ACTIVE: PipelineRun['status'][] = ['pending', 'running', 'awaiting_approval']
const SHA_RE = /^[0-9a-f]{40,64}$/i

function fail(status: number, reason: string, error: string): DeliveryResult {
  return { ok: false, status, reason, error }
}

/** Deployments of the same application (pipeline) are compared for "current" and "previous". */
function sameApp(a: Deployment, b: Deployment): boolean {
  if (a.pipelineId && b.pipelineId) return a.pipelineId === b.pipelineId
  return a.repoFullName === b.repoFullName && a.pipelineName === b.pipelineName
}

/** The images a deployment ran, digests preferred, used to pin a redeploy. */
export function recordedImages(dep: Deployment): { images: string[]; imageDigests: string[] } {
  const imageDigests = dep.imageDigests?.length ? dep.imageDigests : dep.image && /@sha256:[a-f0-9]{64}$/.test(dep.image) ? [dep.image] : []
  const images = dep.images?.length ? dep.images : dep.image ? [dep.image] : []
  return { images, imageDigests }
}

/** Latest deployment per environment and application that has not been rolled back. */
export function currentDeployment(env: string, like: Deployment, deployments: Deployment[]): Deployment | undefined {
  return deployments
    .filter(d => d.environment === env && sameApp(d, like) && d.status !== 'rolled_back' && !d.rolledBack)
    .sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt))[0]
}

/** The last healthy deployment before `dep` in the same environment that can be redeployed. */
export function previousHealthyDeployment(dep: Deployment, deployments: Deployment[]): Deployment | undefined {
  const before = Date.parse(dep.deployedAt)
  return deployments
    .filter(d => d.id !== dep.id && d.environment === dep.environment && sameApp(d, dep)
      && d.status === 'healthy' && !d.rolledBack && Date.parse(d.deployedAt) < before
      && recordedImages(d).images.length > 0)
    .sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt))[0]
}

/**
 * The deploy definition to run in `targetEnv`. Promotions prefer the pipeline's own stage for the target
 * environment; rollbacks prefer the exact snapshot recorded on the deployment being restored.
 */
export function definitionFor(dep: Deployment, pipeline: Pipeline, targetEnv: string, preferSnapshot: boolean): DeployDefinition | undefined {
  const deployStages = pipeline.stages.filter(s => s.type === 'deploy')
  const forTarget = deployStages.find(s => s.environment === targetEnv)
  const byName = deployStages.find(s => s.name === dep.stage)
  const forSource = deployStages.find(s => s.environment === dep.environment)
  const fromPipeline = (s: Pipeline['stages'][number] | undefined) => s ? deployDefinition(s) : undefined
  if (preferSnapshot) return dep.definition ?? fromPipeline(byName ?? forTarget ?? forSource)
  return fromPipeline(forTarget) ?? dep.definition ?? fromPipeline(byName ?? forSource ?? (deployStages.length === 1 ? deployStages[0] : undefined))
}

function sourceRunOf(dep: Deployment): PipelineRun | undefined {
  return loadRuns().find(r => r.id === dep.runId)
}

function startDeliveryRun(opts: {
  kind: RunPromotion['kind']; source: Deployment; pipeline: Pipeline; definition: DeployDefinition
  environment: string; actor: DeliveryActor; replaces?: Deployment; reason?: string
}): DeliveryResult {
  const { kind, source, pipeline, definition, environment, actor, replaces, reason } = opts
  const stageDef = { ...definition, type: 'deploy' as const, environment }
  const problems = deployStageProblems([stageDef])
  if (problems.length) return fail(400, 'invalid_deploy_target', problems.join(' '))

  const sourceRun = sourceRunOf(source)
  const candidate = sourceRun?.commitSha || sourceRun?.checkoutSha || source.commit
  const commitSha = candidate && SHA_RE.test(candidate) ? candidate : undefined
  if (!commitSha && (definition.deployTool === 'helm' || definition.deployTool === 'kustomize')) {
    return fail(409, 'commit_unknown', `The commit of deployment ${source.id} is not known, so its ${definition.deployTool} files cannot be pinned.`)
  }

  const { images, imageDigests } = recordedImages(source)
  const active = loadRuns().find(r => ACTIVE.includes(r.status) && r.promotion?.kind === kind
    && r.environment === environment && r.pipelineId === pipeline.id)
  if (active) return fail(409, 'already_in_progress', `A ${kind} to "${environment}" for this pipeline is already in progress (run ${active.id}).`)

  const stage: StageRun = {
    name: definition.name,
    type: 'deploy',
    environment,
    ...(definition.manifest ? { manifest: definition.manifest } : {}),
    ...(definition.run ? { run: definition.run } : {}),
    ...pickDeployFields(definition),
    status: 'pending',
    logs: [],
    retries: 0,
  }
  if (definition.timeoutMinutes) Object.assign(stage, { timeoutMinutes: definition.timeoutMinutes })

  const trigger: PipelineRun['trigger'] = kind
  const envs = loadEnvironments()
  // Park gated targets immediately so nothing runs before an approver decides.
  const gate = approvalReason(stage, trigger, envs)
  if (gate) stage.approval = pendingApproval(gate, stageApprovers(stage, envs))

  const repo = loadRepos().find(r => r.id === pipeline.repoId)
  const short = (commitSha ?? source.commit).slice(0, 7)
  const branch = sourceRun?.branch ?? (/[*?]/.test(pipeline.branch) ? repo?.defaultBranch || 'main' : pipeline.branch)
  const run = addRun({
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    repoFullName: source.repoFullName || pipeline.repoFullName,
    branch,
    commit: sourceRun?.commit ?? source.commit,
    ...(commitSha ? { commitSha } : {}),
    commitMessage: kind === 'promotion'
      ? `Promote ${short} from ${source.environment} to ${environment}`
      : `Roll back ${environment} to ${short} (deployment ${source.id.slice(0, 8)})`,
    author: actor.name,
    authorEmail: actor.email,
    trigger,
    status: gate ? 'awaiting_approval' : 'pending',
    cloneUrl: repo?.cloneUrl ?? sourceRun?.cloneUrl,
    provider: repo?.provider ?? sourceRun?.provider,
    stages: [stage],
    startedAt: new Date().toISOString(),
    executionMode: 'native',
    environment,
    promotion: {
      kind,
      sourceDeploymentId: source.id,
      sourceEnvironment: source.environment,
      ...(replaces ? { replacesDeploymentId: replaces.id } : {}),
      images,
      imageDigests,
      requestedBy: actor.email,
      ...(reason ? { reason } : {}),
    },
  })
  return { ok: true, run, source, ...(replaces ? { replaced: replaces } : {}), environment }
}

function nativePipeline(dep: Deployment): Pipeline | DeliveryResult {
  const pipeline = loadPipelines().find(p => p.id === dep.pipelineId)
    ?? (dep.pipelineId ? undefined : loadPipelines().find(p => p.name === dep.pipelineName && p.repoFullName === dep.repoFullName))
  if (!pipeline) return fail(409, 'pipeline_not_found', 'The pipeline that produced this deployment no longer exists.')
  if ((pipeline.executionMode ?? 'native') !== 'native') {
    return fail(409, 'unsupported_execution_mode', `Pipeline "${pipeline.name}" deploys through ${pipeline.executionMode}; promote or roll back there.`)
  }
  return pipeline
}

/** Promote the exact image of a healthy deployment to the next environment in the promotion order. */
export function promoteDeployment(id: string, requested: string | undefined, actor: DeliveryActor): DeliveryResult {
  const source = loadDeployments().find(d => d.id === id)
  if (!source) return fail(404, 'deployment_not_found', 'Deployment not found.')
  if (source.status !== 'healthy' || source.rolledBack) return fail(409, 'source_not_healthy', 'Only healthy deployments can be promoted.')
  if (!recordedImages(source).images.length) return fail(409, 'no_image_recorded', 'This deployment has no recorded image to promote.')

  const envs = loadEnvironments()
  const sourceEnv = envs.find(e => e.name === source.environment)
  const next = sourceEnv?.promotesTo
  const environment = requested?.trim() || next
  if (!environment) return fail(400, 'no_promotion_target', `Environment "${source.environment}" has no promotion target. Set "Promotes to" on the Environments page.`)
  if (!envs.some(e => e.name === environment)) return fail(400, 'unknown_environment', `Environment "${environment}" does not exist.`)
  if (environment === source.environment) return fail(400, 'same_environment', 'A deployment cannot be promoted to its own environment.')
  if (environment !== next) {
    return fail(400, 'not_next_environment', `Deployments in "${source.environment}" promote to ${next ? `"${next}"` : 'no environment'}, not "${environment}".`)
  }

  const pipeline = nativePipeline(source)
  if ('ok' in pipeline) return pipeline
  if (!pipeline.enabled) return fail(409, 'pipeline_disabled', `Pipeline "${pipeline.name}" is disabled.`)
  const definition = definitionFor(source, pipeline, environment, false)
  if (!definition) return fail(409, 'no_deploy_definition', `Pipeline "${pipeline.name}" has no deploy stage to promote with.`)
  return startDeliveryRun({ kind: 'promotion', source, pipeline, definition, environment, actor })
}

/** Redeploy the previous healthy deployment of an environment in place of the current one. */
export function rollbackDeployment(id: string, actor: DeliveryActor, reason?: string): DeliveryResult {
  const deployments = loadDeployments()
  const current = deployments.find(d => d.id === id)
  if (!current) return fail(404, 'deployment_not_found', 'Deployment not found.')
  if (current.status === 'rolled_back' || current.rolledBack) return fail(409, 'already_rolled_back', 'This deployment has already been rolled back.')
  if (currentDeployment(current.environment, current, deployments)?.id !== current.id) {
    return fail(409, 'not_current', `Only the current deployment in "${current.environment}" can be rolled back.`)
  }
  const previous = previousHealthyDeployment(current, deployments)
  if (!previous) return fail(409, 'no_previous_deployment', `No earlier healthy deployment with a recorded image exists in "${current.environment}".`)

  const pipeline = nativePipeline(previous)
  if ('ok' in pipeline) return pipeline
  const definition = definitionFor(previous, pipeline, current.environment, true)
  if (!definition) return fail(409, 'no_deploy_definition', 'The deploy definition of the previous deployment is unknown.')
  return startDeliveryRun({ kind: 'rollback', source: previous, pipeline, definition, environment: current.environment, actor, replaces: current, reason })
}
