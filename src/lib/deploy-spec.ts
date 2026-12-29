import type { DeployDefinition, DeployStageFields, DeployTool, PipelineStage, StageRun } from '@/lib/data-store'
import { normalizeStrategyFields, pickStrategyFields, strategyProblems } from '@/lib/deploy-strategy'

export const DEPLOY_TOOLS: DeployTool[] = ['kubectl', 'helm', 'kustomize']

// Mirrors the runner-side checks in src/agent/deploy-stage.mjs; the runner re-validates after {{env}} substitution.
const NAME_WITH_ENV_RE = /^[a-z0-9{]([-a-z0-9{} ]{0,61}[a-z0-9}])?$/
const SET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-[\]]{0,199}$/
const HELM_TIMEOUT_RE = /^\d{1,4}[smh]$/
const CHART_VERSION_RE = /^[0-9A-Za-z.+~^*<>=, ]{1,64}$/
const OCI_REF_RE = /^oci:\/\/[A-Za-z0-9._\-:/]+$/

/** Problem with a repository-relative path, or null when it stays inside the checkout. */
export function repoPathProblem(value: unknown, label: string): string | null {
  if (typeof value !== 'string' || !value.trim()) return `${label} is required.`
  const p = value.trim()
  if (p.length > 300) return `${label} is too long.`
  if (p.startsWith('-')) return `${label} must not start with "-".`
  if (/[\0\r\n]/.test(p)) return `${label} contains invalid characters.`
  if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return `${label} must be a path relative to the repository root.`
  if (p.split(/[\\/]+/).includes('..')) return `${label} must not leave the repository ("..").`
  return null
}

function chartProblem(chart: unknown): string | null {
  if (typeof chart !== 'string' || !chart.trim()) return 'Helm chart is required.'
  const c = chart.trim()
  if (c.startsWith('oci://')) return OCI_REF_RE.test(c) && !c.split('/').includes('..') ? null : 'Helm OCI chart reference is invalid.'
  return repoPathProblem(c, 'Helm chart')
}

/** Validation problems for a deploy stage's helm/kustomize definition (kubectl stages keep their existing rules). */
export function deployDefinitionProblems(stage: DeployStageFields): string[] {
  const tool = stage.deployTool ?? 'kubectl'
  if (!DEPLOY_TOOLS.includes(tool)) return [`Unknown deploy tool "${String(tool)}".`]
  const problems: string[] = []
  if (tool === 'helm') {
    const chart = chartProblem(stage.chart)
    if (chart) problems.push(chart)
    if (typeof stage.release !== 'string' || !NAME_WITH_ENV_RE.test(stage.release.trim())) {
      problems.push('Helm release name is required: lowercase letters, digits and "-" (may use {{env}}).')
    }
    if (stage.namespace !== undefined && (typeof stage.namespace !== 'string' || !NAME_WITH_ENV_RE.test(stage.namespace.trim()))) {
      problems.push('Helm namespace must be lowercase letters, digits and "-" (may use {{env}}).')
    }
    if (stage.valuesFiles !== undefined) {
      if (!Array.isArray(stage.valuesFiles) || stage.valuesFiles.length > 20) problems.push('Helm values files must be a list of at most 20 paths.')
      else for (const f of stage.valuesFiles) { const p = repoPathProblem(f, 'Helm values file'); if (p) problems.push(p) }
    }
    if (stage.set !== undefined) {
      if (!stage.set || typeof stage.set !== 'object' || Array.isArray(stage.set) || Object.keys(stage.set).length > 50) {
        problems.push('Helm set values must be a map of at most 50 entries.')
      } else {
        for (const [k, v] of Object.entries(stage.set)) {
          if (!SET_KEY_RE.test(k)) problems.push(`Helm set key "${k}" is invalid.`)
          if (typeof v !== 'string' || v.length > 1024 || /[\r\n\0]/.test(v)) problems.push(`Helm set value for "${k}" must be a single-line string.`)
        }
      }
    }
    if (stage.helmTimeout !== undefined && (typeof stage.helmTimeout !== 'string' || !HELM_TIMEOUT_RE.test(stage.helmTimeout))) {
      problems.push('Helm timeout must look like 300s, 5m or 1h.')
    }
    if (stage.chartVersion !== undefined && (typeof stage.chartVersion !== 'string' || !CHART_VERSION_RE.test(stage.chartVersion))) {
      problems.push('Helm chart version is invalid.')
    }
  }
  if (tool === 'kustomize') {
    const p = repoPathProblem(stage.overlay, 'Kustomize overlay')
    if (p) problems.push(p)
  }
  problems.push(...strategyProblems(stage))
  return problems
}

/** Trim the deploy fields, drop empty ones, and drop fields that do not belong to the selected tool. */
export function normalizeDeployFields<T extends DeployStageFields>(stage: T): T {
  const {
    deployTool, chart, chartVersion, release, namespace, valuesFiles, set, helmTimeout, overlay, ...rest
  } = stage
  const str = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined
  const out = { ...rest } as T
  if (deployTool === 'helm') {
    const fields: DeployStageFields = {
      deployTool, chart: str(chart), release: str(release), namespace: str(namespace),
      chartVersion: str(chartVersion), helmTimeout: str(helmTimeout),
    }
    // Malformed (non-list / non-map) input is kept as-is so validation reports it.
    if (Array.isArray(valuesFiles)) {
      const files = valuesFiles.map(f => typeof f === 'string' ? f.trim() : f).filter(f => f !== '')
      if (files.length) fields.valuesFiles = files
    } else if (valuesFiles !== undefined) fields.valuesFiles = valuesFiles
    if (set && typeof set === 'object' && !Array.isArray(set)) {
      const entries = Object.entries(set).map(([k, v]) => [k.trim(), v] as const).filter(([k]) => k)
      if (entries.length) fields.set = Object.fromEntries(entries)
    } else if (set !== undefined) fields.set = set
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) (out as Record<string, unknown>)[k] = v
  } else if (deployTool === 'kustomize') {
    out.deployTool = deployTool
    if (str(overlay)) out.overlay = str(overlay)
  } else if (deployTool !== undefined && deployTool !== 'kubectl') {
    out.deployTool = deployTool
  }
  return normalizeStrategyFields(out)
}

/** The deploy fields of a stage, for copying a pipeline stage into a run. */
export function pickDeployFields(stage: DeployStageFields): DeployStageFields {
  const out: DeployStageFields = {}
  if (stage.deployTool) out.deployTool = stage.deployTool
  if (stage.chart) out.chart = stage.chart
  if (stage.chartVersion) out.chartVersion = stage.chartVersion
  if (stage.release) out.release = stage.release
  if (stage.namespace) out.namespace = stage.namespace
  if (stage.valuesFiles?.length) out.valuesFiles = [...stage.valuesFiles]
  if (stage.set && Object.keys(stage.set).length) out.set = { ...stage.set }
  if (stage.helmTimeout) out.helmTimeout = stage.helmTimeout
  if (stage.overlay) out.overlay = stage.overlay
  Object.assign(out, pickStrategyFields(stage))
  return out
}

/** Snapshot of the deploy stage that produced a deployment, so rollbacks redeploy the same definition. */
export function deployDefinition(stage: PipelineStage | StageRun): DeployDefinition {
  return {
    name: stage.name,
    ...pickDeployFields(stage),
    ...(stage.manifest ? { manifest: stage.manifest } : {}),
    ...(!stage.manifest && stage.run ? { run: stage.run } : {}),
    ...('timeoutMinutes' in stage && typeof stage.timeoutMinutes === 'number' ? { timeoutMinutes: stage.timeoutMinutes } : {}),
  }
}

/** Short human description of a deploy definition: the tool and what it applies. */
export function describeDeploySource(stage: DeployStageFields & { name?: string }, environment?: string): { tool: DeployTool; source: string } {
  const env = (v: string) => environment ? v.replace(/\{\{\s*env\s*\}\}/g, environment) : v
  const tool = stage.deployTool ?? 'kubectl'
  if (tool === 'helm') return { tool, source: `${env(stage.chart ?? '?')} → release ${env(stage.release ?? '?')}${stage.namespace ? ` (ns ${env(stage.namespace)})` : ''}` }
  if (tool === 'kustomize') return { tool, source: env(stage.overlay ?? '?') }
  return { tool, source: `manifest:${stage.name ?? 'deploy'}` }
}
