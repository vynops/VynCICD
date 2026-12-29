import type { DeployTool, Pipeline, Repository } from '@/lib/data-store'
import type { ArgoApplicationStatus } from '@/lib/argocd'
import type { JenkinsJobInfo } from '@/lib/jenkins'
import { resolveDeployTarget } from '@/lib/clusters'
import { describeDeploySource } from '@/lib/deploy-spec'

export type PipelineTarget =
  | { mode: 'native'; stages: { stage: string; environment?: string; cluster?: string; protected?: boolean; ok: boolean; problem?: string; tool?: DeployTool; source?: string }[] }
  | {
      mode: 'argocd'; application?: string; project?: string; ok: boolean; error?: string
      destination?: { server?: string; name?: string; namespace?: string; inCluster: boolean }
      source?: { repoURL?: string; path?: string; targetRevision?: string }
      sync?: string; health?: string
    }
  | {
      mode: 'jenkinsfile'; job?: string; jobUrl?: string; jobError?: string
      scriptSource: 'inline' | 'scm' | 'unknown'; configureUrl?: string
      jenkinsfilePath?: string; scriptRepo?: string; scriptBranch?: string; jenkinsfileUrl?: string
    }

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
  repos?: Repository[]
  giteaUrl?: string
  getArgoApplication: (name: string) => Promise<ArgoApplicationStatus>
  getJenkinsJob: (job: string) => Promise<JenkinsJobInfo>
}

/** The VynCICD repository a Git remote URL points to, matched by owner/name (remote hosts may be internal addresses). */
function repoForRemote(remote: string | undefined, repos: Repository[]) {
  const tail = remote?.replace(/\.git$/, '').replace(/\/$/, '').toLowerCase()
  return tail ? repos.find(r => tail.endsWith(`/${r.fullName.toLowerCase()}`) || tail.endsWith(`:${r.fullName.toLowerCase()}`)) : undefined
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
    if (!pipeline.jenkinsJob) return { mode, scriptSource: 'unknown', jobError: 'No Jenkins job configured.' }
    try {
      const job = await deps.getJenkinsJob(pipeline.jenkinsJob)
      const base = { mode, job: pipeline.jenkinsJob, jobUrl: job.url } as const
      if (job.definition === 'inline') return { ...base, scriptSource: 'inline', configureUrl: `${job.url.replace(/\/$/, '')}/configure` }
      if (job.definition !== 'scm') return { ...base, scriptSource: 'unknown' }
      const path = job.scriptPath || 'Jenkinsfile'
      const repo = repoForRemote(job.scmUrl, deps.repos ?? [])
      const branch = job.scmBranch?.replace(/^(\*\/|refs\/heads\/)/, '')
      return {
        ...base, scriptSource: 'scm', jenkinsfilePath: path, scriptRepo: job.scmUrl, scriptBranch: branch,
        jenkinsfileUrl: repoFileUrl(repo, branch ?? '', path, deps.giteaUrl),
      }
    } catch (e) {
      return { mode, job: pipeline.jenkinsJob, scriptSource: 'unknown', jobError: e instanceof Error ? e.message : String(e) }
    }
  }
  return {
    mode: 'native',
    stages: pipeline.stages.filter(s => s.type === 'deploy').map(s => {
      const t = resolveDeployTarget(s.environment)
      // Helm/kustomize stages also show what they deploy; kubectl manifests stay as before.
      const how = s.deployTool && s.deployTool !== 'kubectl' ? describeDeploySource(s, t.ok ? t.environment.name : s.environment) : undefined
      const tool = how ? { tool: how.tool, source: how.source } : {}
      return t.ok
        ? { stage: s.name, environment: t.environment.name, cluster: t.cluster.name, protected: t.environment.protected, ok: true, ...tool }
        : { stage: s.name, environment: s.environment, ok: false, problem: t.reason, ...tool }
    }),
  }
}
