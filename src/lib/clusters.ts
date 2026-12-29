import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import {
  loadClusters, loadEnvironments, loadPipelines,
  type Cluster, type ClusterCheck, type Environment, type EnvType, type Pipeline,
} from '@/lib/data-store'
import { deployDefinitionProblems, normalizeDeployFields } from '@/lib/deploy-spec'

export const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
export const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/

export type KubectlExec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

const defaultExec: KubectlExec = args => new Promise(resolve => {
  execFile('kubectl', args, { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (err?.message ?? '')) })
  })
})

function firstLine(text: string) {
  return text.trim().split('\n')[0]?.slice(0, 300) ?? ''
}

/** Verify a kubeconfig before it may back a cluster: reachable, able to deploy, and not cluster-admin. */
export async function verifyCluster(
  input: { kubeconfigPath: string; context?: string },
  exec: KubectlExec = defaultExec,
): Promise<ClusterCheck> {
  const check: ClusterCheck = { ok: false, checkedAt: new Date().toISOString(), canDeploy: false, clusterAdmin: false, errors: [] }
  const kubeconfigPath = input.kubeconfigPath?.trim() ?? ''
  if (!kubeconfigPath || !path.isAbsolute(kubeconfigPath)) {
    check.errors.push('Kubeconfig path must be an absolute path on the VynCICD server.')
    return check
  }
  try {
    if (!fs.statSync(/*turbopackIgnore: true*/ kubeconfigPath).isFile()) throw new Error('not a file')
    fs.accessSync(/*turbopackIgnore: true*/ kubeconfigPath, fs.constants.R_OK)
  } catch {
    check.errors.push(`Kubeconfig not readable by VynCICD: ${kubeconfigPath}`)
    return check
  }

  const base = ['--kubeconfig', kubeconfigPath, ...(input.context ? ['--context', input.context] : []), '--request-timeout=8s']

  const view = await exec([...base, 'config', 'view', '--minify', '-o', 'json'])
  if (view.code !== 0) {
    check.errors.push(`Kubeconfig/context invalid: ${firstLine(view.stderr) || 'kubectl config view failed'}`)
    return check
  }
  try {
    const cfg = JSON.parse(view.stdout) as {
      'current-context'?: string
      clusters?: { cluster?: { server?: string } }[]
      contexts?: { name?: string; context?: { namespace?: string } }[]
    }
    check.context = input.context || cfg['current-context'] || cfg.contexts?.[0]?.name
    check.server = cfg.clusters?.[0]?.cluster?.server
    check.defaultNamespace = cfg.contexts?.[0]?.context?.namespace || 'default'
  } catch {
    check.errors.push('Kubeconfig could not be parsed.')
    return check
  }

  const version = await exec([...base, 'version', '-o', 'json'])
  try {
    check.version = (JSON.parse(version.stdout) as { serverVersion?: { gitVersion?: string } }).serverVersion?.gitVersion
  } catch { /* handled below */ }
  if (!check.version) {
    check.errors.push(`Cluster not reachable: ${firstLine(version.stderr) || 'no server version returned'}`)
    return check
  }

  const admin = await exec([...base, 'auth', 'can-i', '*', '*', '--all-namespaces'])
  check.clusterAdmin = admin.stdout.trim() === 'yes'
  if (check.clusterAdmin) check.errors.push('Credential has full cluster-admin rights. Use a scoped deploy service account instead.')

  const deploy = await exec([...base, 'auth', 'can-i', 'create', 'deployments.apps', '-n', check.defaultNamespace])
  check.canDeploy = deploy.stdout.trim() === 'yes'
  if (!check.canDeploy) check.errors.push(`Credential cannot create deployments in its default namespace "${check.defaultNamespace}".`)

  check.ok = check.errors.length === 0
  return check
}

export function publicCluster(c: Cluster) {
  return { ...c, ready: !!c.lastCheck?.ok }
}

export type DeployTarget =
  | { ok: true; environment: Environment; cluster: Cluster }
  | { ok: false; reason: string }

/** Resolve the cluster a deploy stage may use. The environment selects the cluster; the manifest selects the namespace. */
export function resolveDeployTarget(
  environmentName: string | undefined,
  envs: Environment[] = loadEnvironments(),
  clusters: Cluster[] = loadClusters(),
): DeployTarget {
  const name = environmentName?.trim()
  if (!name) return { ok: false, reason: 'Deploy stage has no environment. Select one of the configured environments.' }
  const environment = envs.find(e => e.name === name)
  if (!environment) return { ok: false, reason: `Environment "${name}" does not exist. Create it under Environments first.` }
  if (!environment.clusterName) return { ok: false, reason: `Environment "${name}" has no cluster assigned.` }
  const cluster = clusters.find(c => c.name === environment.clusterName)
  if (!cluster) return { ok: false, reason: `Environment "${name}" points to cluster "${environment.clusterName}", which is not registered.` }
  if (!cluster.lastCheck?.ok) return { ok: false, reason: `Cluster "${cluster.name}" has not passed its connection check. Re-test it under Environments → Clusters.` }
  return { ok: true, environment, cluster }
}

/** Deploy-stage problems for a native pipeline's stage list; empty when every deploy stage resolves. */
export function deployStageProblems(
  stages: Pipeline['stages'] | undefined,
  envs: Environment[] = loadEnvironments(),
  clusters: Cluster[] = loadClusters(),
): string[] {
  return (stages ?? [])
    .filter(s => s.type === 'deploy')
    .flatMap(s => {
      const target = resolveDeployTarget(s.environment, envs, clusters)
      return [
        ...(target.ok ? [] : [`Stage "${s.name}": ${target.reason}`]),
        ...deployDefinitionProblems(s).map(p => `Stage "${s.name}": ${p}`),
      ]
    })
}

/** Drop the legacy per-stage cluster override so the environment is the only cluster selector. */
export function normalizeStages(stages: Pipeline['stages'] | undefined): Pipeline['stages'] {
  return (stages ?? []).map(s => {
    const { clusterName: _legacyCluster, ...rest } = s
    void _legacyCluster
    return s.type === 'deploy' ? normalizeDeployFields({ ...rest, environment: s.environment?.trim() || undefined }) : rest
  })
}

export function deployEnvironments(stages: Pipeline['stages']): string[] {
  return Array.from(new Set(stages.filter(s => s.type === 'deploy' && s.environment).map(s => s.environment!)))
}

export function pipelinesUsingEnvironment(name: string, pipelines: Pipeline[] = loadPipelines()): Pipeline[] {
  return pipelines.filter(p => p.environments?.includes(name) || p.stages?.some(s => s.type === 'deploy' && s.environment === name))
}

export function environmentsUsingCluster(name: string, envs: Environment[] = loadEnvironments()): Environment[] {
  return envs.filter(e => e.clusterName === name)
}

const ENV_TYPES: EnvType[] = ['development', 'staging', 'production', 'preview', 'custom']
export type EnvironmentInput = Pick<Environment, 'name' | 'type' | 'url' | 'clusterName' | 'protected' | 'requiresApproval' | 'approvers' | 'promotesTo'>

/** Validate environment input against existing environments and registered clusters. */
export function validateEnvironment(
  body: unknown,
  envs: Environment[],
  clusters: Cluster[] = loadClusters(),
  selfId?: string,
): { value: EnvironmentInput } | { error: string; status: number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid environment details.', status: 400 }
  const b = body as Record<string, unknown>
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!ENV_NAME_RE.test(name)) return { error: 'Environment name must be 1-63 letters, digits, ".", "_" or "-".', status: 400 }
  if (envs.some(e => e.id !== selfId && e.name.toLowerCase() === name.toLowerCase())) {
    return { error: `Environment "${name}" already exists.`, status: 409 }
  }
  const type = ENV_TYPES.includes(b.type as EnvType) ? b.type as EnvType : 'custom'
  const clusterName = typeof b.clusterName === 'string' ? b.clusterName.trim() : ''
  if (!clusterName) return { error: 'Select a registered cluster for this environment.', status: 400 }
  const cluster = clusters.find(c => c.name === clusterName)
  if (!cluster) return { error: `Cluster "${clusterName}" is not registered. Register it under Clusters first.`, status: 400 }
  if (!cluster.lastCheck?.ok) return { error: `Cluster "${clusterName}" has not passed its connection check. Re-test it first.`, status: 400 }
  const requiresApproval = b.requiresApproval === true
  const approvers = Array.isArray(b.approvers)
    ? b.approvers.filter((a): a is string => typeof a === 'string' && !!a.trim()).map(a => a.trim())
    : []
  const promotesTo = typeof b.promotesTo === 'string' && b.promotesTo.trim() ? b.promotesTo.trim() : undefined
  if (promotesTo) {
    const problem = promotionOrderProblem(name, promotesTo, envs, selfId)
    if (problem) return { error: problem, status: 400 }
  }
  return {
    value: {
      name, type, clusterName,
      url: typeof b.url === 'string' && b.url.trim() ? b.url.trim() : undefined,
      protected: typeof b.protected === 'boolean' ? b.protected : type === 'production' || type === 'staging',
      requiresApproval,
      approvers: requiresApproval ? approvers : [],
      ...(promotesTo ? { promotesTo } : {}),
    },
  }
}

/** Why `name` may not promote to `promotesTo`: unknown target, itself, or a loop in the promotion order. */
export function promotionOrderProblem(name: string, promotesTo: string, envs: Environment[], selfId?: string): string | null {
  const others = envs.filter(e => e.id !== selfId)
  if (promotesTo.toLowerCase() === name.toLowerCase()) return 'An environment cannot promote to itself.'
  if (!others.some(e => e.name === promotesTo)) return `Promotion target "${promotesTo}" does not exist.`
  const seen = new Set<string>([name])
  for (let next: string | undefined = promotesTo; next; next = others.find(e => e.name === next)?.promotesTo) {
    if (seen.has(next)) return `Promoting "${name}" to "${promotesTo}" would create a loop in the promotion order.`
    seen.add(next)
  }
  return null
}

/** The environment a deployment in `name` is promoted to next, if the promotion order defines one. */
export function nextEnvironment(name: string, envs: Environment[] = loadEnvironments()): Environment | undefined {
  const next = envs.find(e => e.name === name)?.promotesTo
  return next ? envs.find(e => e.name === next) : undefined
}
