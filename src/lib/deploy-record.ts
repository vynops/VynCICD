import type { AnalysisCheckResult, Deployment, DeployStrategy, DeployTool, PipelineRun, ProgressiveRecord, ProgressiveStepRecord, StageRun } from '@/lib/data-store'
import { DEPLOY_TOOLS, deployDefinition, describeDeploySource } from '@/lib/deploy-spec'
import { DEPLOY_STRATEGIES } from '@/lib/deploy-strategy'

/** What the runner reports about a deploy stage (see src/agent/deploy-stage.mjs). */
export interface DeployReport {
  tool: DeployTool
  source?: string
  namespace?: string
  images: string[]
  imageDigests: string[]
  strategy?: DeployStrategy
  progressive?: ProgressiveRecord
}

const OUTCOMES: ProgressiveRecord['outcome'][] = ['promoted', 'rolled_back', 'rollback_failed', 'failed']
const CHECKS: AnalysisCheckResult['check'][] = ['readiness', 'restarts', 'http', 'prometheus']
const COLOR_RE = /^[a-z][a-z0-9-]{0,19}$/

function text(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
}

function isoTime(v: unknown): string {
  return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : new Date().toISOString()
}

function num(v: unknown, min: number, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined
}

/** Validate the runner's progressive-delivery record; malformed entries are dropped. */
export function parseProgressiveRecord(raw: unknown): ProgressiveRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (!DEPLOY_STRATEGIES.includes(r.strategy as DeployStrategy) || !OUTCOMES.includes(r.outcome as ProgressiveRecord['outcome'])) return undefined
  const analysis: AnalysisCheckResult[] = (Array.isArray(r.analysis) ? r.analysis : []).slice(0, 100).flatMap(a => {
    if (!a || typeof a !== 'object') return []
    const c = a as Record<string, unknown>
    if (!CHECKS.includes(c.check as AnalysisCheckResult['check']) || typeof c.ok !== 'boolean') return []
    return [{ phase: text(c.phase, 80) ?? 'analysis', check: c.check as AnalysisCheckResult['check'], ok: c.ok, detail: text(c.detail, 300) ?? '', at: isoTime(c.at) }]
  })
  const steps: ProgressiveStepRecord[] = (Array.isArray(r.steps) ? r.steps : []).slice(0, 10).flatMap(s => {
    if (!s || typeof s !== 'object') return []
    const x = s as Record<string, unknown>
    const index = num(x.index, 1, 10)
    const weight = num(x.weight, 0, 100)
    if (index === undefined || weight === undefined || (x.status !== 'passed' && x.status !== 'failed')) return []
    const effectiveWeight = num(x.effectiveWeight, 0, 100)
    const canaryReplicas = num(x.canaryReplicas, 0, 10000)
    const stableReplicas = num(x.stableReplicas, 0, 10000)
    return [{
      index, weight, status: x.status, at: isoTime(x.at),
      ...(effectiveWeight !== undefined ? { effectiveWeight } : {}),
      ...(canaryReplicas !== undefined ? { canaryReplicas } : {}),
      ...(stableReplicas !== undefined ? { stableReplicas } : {}),
    }]
  })
  const totalSteps = num(r.totalSteps, 0, 10)
  return {
    strategy: r.strategy as DeployStrategy,
    outcome: r.outcome as ProgressiveRecord['outcome'],
    ...(text(r.reason, 300) ? { reason: text(r.reason, 300) } : {}),
    ...(typeof r.color === 'string' && COLOR_RE.test(r.color) ? { color: r.color } : {}),
    ...(typeof r.previousColor === 'string' && COLOR_RE.test(r.previousColor) ? { previousColor: r.previousColor } : {}),
    ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(steps.length || r.strategy === 'canary' ? { steps } : {}),
    analysis,
  }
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
  const progressive = parseProgressiveRecord(r.progressive)
  return {
    tool: r.tool as DeployTool,
    ...(typeof r.source === 'string' && r.source.trim() ? { source: r.source.trim().slice(0, 300) } : {}),
    ...(typeof r.namespace === 'string' && NAMESPACE_RE.test(r.namespace) ? { namespace: r.namespace } : {}),
    images: imageList(r.images),
    imageDigests: imageList(r.imageDigests, true),
    ...(progressive ? { strategy: progressive.strategy, progressive } : {}),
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
    ...(report?.progressive ? progressiveFields(report.progressive) : stage.strategy && stage.strategy !== 'rolling' ? { strategy: stage.strategy } : {}),
  }
}

function progressiveFields(progressive: ProgressiveRecord): Partial<Deployment> {
  const passed = (progressive.steps ?? []).filter(s => s.status === 'passed').map(s => s.weight)
  return {
    strategy: progressive.strategy,
    progressive,
    ...(progressive.strategy === 'canary' ? { canaryPct: progressive.outcome === 'promoted' ? 100 : passed.length ? Math.max(...passed) : 0 } : {}),
  }
}

/**
 * Status of a deploy that reached the cluster but failed its analysis: automatically rolled back deploys are recorded as
 * `rolled_back` (like manual rollbacks), the rest as `failed`; both count as change failures in DORA.
 */
export function failedDeploymentStatus(progressive: ProgressiveRecord): Pick<Deployment, 'status' | 'rolledBack' | 'healthGatePassed' | 'rollbackReason'> {
  const reason = progressive.reason ?? 'Analysis failed'
  return progressive.outcome === 'rolled_back'
    ? { status: 'rolled_back', rolledBack: true, healthGatePassed: false, rollbackReason: `Automatic rollback: ${reason}` }
    : { status: 'failed', rolledBack: false, healthGatePassed: false, rollbackReason: reason }
}
