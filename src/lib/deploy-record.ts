import type { Deployment, DeployTool, PipelineRun, StageRun } from '@/lib/data-store'
import { DEPLOY_TOOLS, deployDefinition, describeDeploySource } from '@/lib/deploy-spec'

/** What the runner reports about a successful deploy stage (see src/agent/deploy-stage.mjs). */
export interface DeployReport {
  tool: DeployTool
  source?: string
  namespace?: string
  images: string[]
  imageDigests: string[]
}

const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,299}$/
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

function imageList(value: unknown, digestsOnly = false): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value
    .filter((v): v is string => typeof v === 'string' && IMAGE_REF_RE.test(v))
    .filter(v => !digestsOnly || /@sha256:[a-f0-9]{64}$/.test(v))))
    .slice(0, 20)
}

/** Validate the runner's deploy report; anything malformed is dropped rather than stored. */
export function parseDeployReport(raw: unknown): DeployReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!DEPLOY_TOOLS.includes(r.tool as DeployTool)) return null
  return {
    tool: r.tool as DeployTool,
    ...(typeof r.source === 'string' && r.source.trim() ? { source: r.source.trim().slice(0, 300) } : {}),
    ...(typeof r.namespace === 'string' && NAMESPACE_RE.test(r.namespace) ? { namespace: r.namespace } : {}),
    images: imageList(r.images),
    imageDigests: imageList(r.imageDigests, true),
  }
}

/** Deployment-record fields describing how a deploy stage deployed and what it runs. */
export function deploymentFields(run: Pick<PipelineRun, 'pipelineId' | 'promotion'>, stage: StageRun, report: DeployReport | null): Partial<Deployment> {
  const described = describeDeploySource(stage, stage.environment)
  const images = report?.images ?? []
  const imageDigests = report?.imageDigests ?? []
  const image = imageDigests[0] ?? images[0]
  const promotion = run.promotion
  return {
    pipelineId: run.pipelineId,
    stage: stage.name,
    deployTool: report?.tool ?? described.tool,
    deploySource: report?.source ?? described.source,
    images,
    imageDigests,
    ...(image ? { image } : {}),
    ...(report?.namespace ? { k8sNamespace: report.namespace } : {}),
    definition: deployDefinition(stage),
    origin: promotion ? promotion.kind : 'deploy',
    ...(promotion?.kind === 'promotion' ? { promotedFrom: promotion.sourceDeploymentId } : {}),
    ...(promotion?.kind === 'rollback' && promotion.replacesDeploymentId ? { rollbackOf: promotion.replacesDeploymentId } : {}),
  }
}
