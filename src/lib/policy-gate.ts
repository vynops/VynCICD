import { loadDeployments, loadPipelines, loadRuns, loadScans, type Environment, type PipelineRun, type StageRun } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { loadPolicyConfig } from '@/lib/policy-store'
import { loadSupplyChainRecords } from '@/lib/supply-chain-store'
import { effectiveRules, evaluateRules, queryOpa, type FetchLike, type PolicyConfig, type PolicyDecision, type PolicyInput } from '@/lib/policy'
import {
  deployImageDigests, digestFacts, imageDigest, imageRegistry, manifestImageRefs, scansForRun, vulnerabilitySummary,
  type SupplyChainRecord,
} from '@/lib/supply-chain'

// Server-side deploy policy gate, evaluated when a deploy stage asks to start (POST /api/runs/[id]/stage
// with status "running"), after approval gates. A runner, repository file or webhook cannot skip it.

export function policyApplies(config: PolicyConfig, env: Environment | undefined, stage: StageRun): boolean {
  if (stage.type !== 'deploy' || !stage.environment) return false
  return !!config.opa?.url || !!config.environments[stage.environment] || env?.requireSignedImages === true || env?.requireProvenance === true
}

/** The OPA/rules input document for a deploy stage. */
export function buildPolicyInput(args: {
  run: PipelineRun; stage: StageRun; env: Environment | undefined; records: SupplyChainRecord[]
  scans: ReturnType<typeof vulnerabilitySummary>; pipeline?: { id: string; name: string; definitionSource?: string }
  timezone: string; now: Date
}): PolicyInput {
  const { run, stage, env, records, scans, pipeline, timezone, now } = args
  const digests = deployImageDigests(run, stage, records)
  const refs = Array.from(new Set([...digests, ...((stage.deployTool ?? 'kubectl') === 'kubectl' ? manifestImageRefs(stage.manifest) : [])]))
  const images = refs.map(ref => {
    const digest = imageDigest(ref)
    const facts = digest ? digestFacts(records, ref) : { recorded: false, signed: false, provenance: false, sbom: false, keyIds: [] as string[] }
    return { image: ref, registry: imageRegistry(ref), ...(digest ? { digest } : {}), recorded: facts.recorded, signed: facts.signed, provenance: facts.provenance, sbom: facts.sbom, keyIds: facts.keyIds }
  })
  return {
    run: {
      id: run.id, pipelineId: run.pipelineId, pipelineName: run.pipelineName, repoFullName: run.repoFullName, branch: run.branch,
      commit: run.commitSha ?? run.checkoutSha ?? run.commit, trigger: run.trigger, untrusted: run.untrusted === true,
      ...(run.promotion ? { promotion: {
        kind: run.promotion.kind, sourceDeploymentId: run.promotion.sourceDeploymentId,
        sourceEnvironment: run.promotion.sourceEnvironment, requestedBy: run.promotion.requestedBy,
      } } : {}),
    },
    stage: { name: stage.name, type: stage.type ?? 'deploy', deployTool: stage.deployTool ?? 'kubectl' },
    environment: {
      name: stage.environment ?? '', type: env?.type, protected: env?.protected === true, requiresApproval: env?.requiresApproval === true,
      requireSignedImages: env?.requireSignedImages === true, requireProvenance: env?.requireProvenance === true,
    },
    pipeline: pipeline ? { id: pipeline.id, name: pipeline.name, ...(pipeline.definitionSource ? { definitionSource: pipeline.definitionSource } : {}) } : null,
    images,
    scans,
    trigger: run.trigger,
    user: run.promotion?.requestedBy ?? stage.approval?.decidedBy ?? run.author,
    approval: stage.approval ? { status: stage.approval.status, decidedBy: stage.approval.decidedBy, decidedAt: stage.approval.decidedAt } : null,
    time: now.toISOString(),
    timezone,
  }
}

/** Decision for a deploy stage, or null when no policy applies to its environment. */
export async function evaluateDeployPolicy(
  run: PipelineRun, stage: StageRun, environments: Environment[],
  options: { now?: Date; fetchImpl?: FetchLike } = {},
): Promise<PolicyDecision | null> {
  const config = loadPolicyConfig()
  const env = environments.find(e => e.name === stage.environment)
  if (!policyApplies(config, env, stage)) return null
  const now = options.now ?? new Date()
  const records = loadSupplyChainRecords()
  const sourceRunId = run.promotion ? loadDeployments().find(d => d.id === run.promotion?.sourceDeploymentId)?.runId : undefined
  const scans = vulnerabilitySummary(scansForRun(run, loadScans(), loadRuns(), sourceRunId))
  const pipeline = loadPipelines().find(p => p.id === run.pipelineId)
  const input = buildPolicyInput({ run, stage, env, records, scans, pipeline, timezone: getSettings().timezone || 'UTC', now })

  const reasons = evaluateRules(effectiveRules(config.environments[stage.environment!], input.environment), input, now)
  const sources = ['rules']
  if (config.opa?.url) {
    sources.push('opa')
    const opa = await queryOpa(config.opa, input, options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike), process.env.VYNCICD_OPA_TOKEN || undefined)
    if (!opa.allow) reasons.push(...opa.reasons)
  }
  return { allowed: reasons.length === 0, reasons, sources }
}
