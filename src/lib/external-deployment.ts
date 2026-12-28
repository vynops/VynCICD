import { loadRuns, loadPipelines, loadDeployments, addDeployment, type Deployment } from '@/lib/data-store'

// Records a deployment for a successful Jenkins or Argo CD run. Pollers call this
// repeatedly, so at most one record is kept per run. Runs without a target
// environment (e.g. CI-only Jenkins jobs) are not deployments and are skipped.
export function recordExternalDeployment(runId: string, opts: { fallbackEnvironment?: string; k8sNamespace?: string } = {}): Deployment | null {
  const run = loadRuns().find(item => item.id === runId)
  if (!run || run.status !== 'success') return null
  if (loadDeployments().some(item => item.runId === runId)) return null
  const pipeline = loadPipelines().find(item => item.id === run.pipelineId)
  const environment = run.environment || pipeline?.environments?.[0] || opts.fallbackEnvironment
  if (!environment) return null
  const finishedAt = run.finishedAt ?? new Date().toISOString()
  return addDeployment({
    runId,
    pipelineName: run.pipelineName,
    repoFullName: run.repoFullName,
    environment,
    version: (run.commit ?? '').slice(0, 7),
    commit: run.commit ?? '',
    author: run.author ?? '',
    status: 'healthy',
    healthGatePassed: true,
    rolledBack: false,
    deployedAt: finishedAt,
    finishedAt,
    ...(run.durationMs !== undefined && { durationMs: run.durationMs }),
    ...(opts.k8sNamespace ? { k8sNamespace: opts.k8sNamespace } : {}),
  })
}
