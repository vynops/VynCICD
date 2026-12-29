import type { Pipeline, Repository } from '@/lib/data-store'
import type { ArgoApplicationStatus } from '@/lib/argocd'
import { resolveDeployTarget } from '@/lib/clusters'

export type PipelineTarget =
  | { mode: 'native'; stages: { stage: string; environment?: string; cluster?: string; protected?: boolean; ok: boolean; problem?: string }[] }
  | {
      mode: 'argocd'; application?: string; project?: string; ok: boolean; error?: string
      destination?: { server?: string; name?: string; namespace?: string; inCluster: boolean }
      source?: { repoURL?: string; path?: string; targetRevision?: string }
      sync?: string; health?: string
    }
  | { mode: 'jenkinsfile'; job?: string; jobUrl?: string; jobError?: string; jenkinsfilePath: string; jenkinsfileUrl?: string }

const IN_CLUSTER = 'https://kubernetes.default.svc'

/** Browser URL of a file in a repository, or undefined when the repo's web location is unknown. */
export function repoFileUrl(repo: Repository | undefined, branch: string, filePath: string, giteaUrl?: string): string | undefined {
  if (!repo) return undefined
  const fromClone = repo.cloneUrl && /^https?:\/\//.test(repo.cloneUrl) ? repo.cloneUrl.replace(/\.git$/, '').replace(/\/$/, '') : undefined
  const hosts: Record<string, string | undefined> = {
    github: 'https://github.com', gitlab: 'https://gitlab.com', bitbucket: 'https://bitbucket.org', gitea: giteaUrl?.replace(/\/$/, ''),
  }
  const base = fromClone ?? (hosts[repo.provider] ? `${hosts[repo.provider]}/${repo.fullName}` : undefined)
  if (!base) return undefined
  const ref = !branch || /[*?]/.test(branch) ? repo.defaultBranch || 'main' : branch
  const file = filePath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
  const sep = { github: `blob/${ref}`, gitlab: `-/blob/${ref}`, bitbucket: `src/${ref}`, gitea: `src/branch/${ref}` }[repo.provider]
  return `${base}/${sep}/${file}`
}

export interface TargetDeps {
  repo?: Repository
  giteaUrl?: string
  getArgoApplication: (name: string) => Promise<ArgoApplicationStatus>
  getJenkinsJobUrl: (job: string) => Promise<string>
}

/** Where a pipeline deploys: VynCICD environments for native pipelines, read-only external targets otherwise. */
export async function describePipelineTarget(pipeline: Pipeline, deps: TargetDeps): Promise<PipelineTarget> {
  const mode = pipeline.executionMode ?? 'native'
  if (mode === 'argocd') {
    const application = pipeline.argoCdApplication
    if (!application) return { mode, ok: false, error: 'No Argo CD application configured.' }
    try {
      const app = await deps.getArgoApplication(application)
      const d = app.spec?.destination ?? {}
      const s = app.spec?.source ?? {}
      return {
        mode, application, project: app.spec?.project ?? pipeline.argoCdProject, ok: true,
        destination: { server: d.server, name: d.name, namespace: d.namespace, inCluster: d.server === IN_CLUSTER || d.name === 'in-cluster' },
        source: { repoURL: s.repoURL, path: s.path, targetRevision: s.targetRevision },
        sync: app.status?.sync?.status, health: app.status?.health?.status,
      }
    } catch (e) {
      return { mode, application, project: pipeline.argoCdProject, ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  if (mode === 'jenkinsfile') {
    const jenkinsfilePath = pipeline.jenkinsfilePath || 'Jenkinsfile'
    const result: PipelineTarget = {
      mode, job: pipeline.jenkinsJob, jenkinsfilePath,
      jenkinsfileUrl: repoFileUrl(deps.repo, pipeline.branch, jenkinsfilePath, deps.giteaUrl),
    }
    if (pipeline.jenkinsJob) {
      try { result.jobUrl = await deps.getJenkinsJobUrl(pipeline.jenkinsJob) } catch (e) { result.jobError = e instanceof Error ? e.message : String(e) }
    }
    return result
  }
  return {
    mode: 'native',
    stages: pipeline.stages.filter(s => s.type === 'deploy').map(s => {
      const t = resolveDeployTarget(s.environment)
      return t.ok
        ? { stage: s.name, environment: t.environment.name, cluster: t.cluster.name, protected: t.environment.protected, ok: true }
        : { stage: s.name, environment: s.environment, ok: false, problem: t.reason }
    }),
  }
}
