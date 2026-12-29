import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import type { AppSettings } from '@/lib/settings-store'
import type { Pipeline } from '@/lib/data-store'
import { DEFAULT_DEFINITION_PATH, formatSpecErrors, MAX_DEFINITION_BYTES, parsePipelineYaml, validDefinitionPath, type PipelineSpec, type SpecError } from '@/lib/pipeline-spec'
import type { PipelineTemplate } from '@/lib/template-spec'

const execFileAsync = promisify(execFile)
const DEFAULT_GITEA_URL = 'http://localhost:10080'
const GIT_TIMEOUT_MS = Number(process.env.VYNCICD_DEFINITION_TIMEOUT_MS ?? 30000)

export type ResolvedDefinition =
  | ({ ok: true; path: string; sha?: string; ref: string } & PipelineSpec)
  | { ok: false; path: string; ref: string; error: string; errors?: SpecError[] }

export type RepoFile =
  | { ok: true; content: string; sha: string }
  | { ok: false; error: string; missing?: boolean }

/** Clone URL + redaction, mirroring the runner's giteaCloneSource so the file comes from the same source the build clones. */
export function repoCloneSource(settings: Pick<AppSettings, 'giteaUrl' | 'giteaToken'>, repoFullName: string) {
  const baseUrl = (settings.giteaUrl || process.env.GITEA_URL || DEFAULT_GITEA_URL).replace(/\/+$/, '')
  const token = settings.giteaToken || process.env.GITEA_TOKEN || ''
  const url = token
    ? baseUrl.replace('://', `://oauth2:${encodeURIComponent(token)}@`) + `/${repoFullName}.git`
    : `${baseUrl}/${repoFullName}.git`
  const redact = (text: unknown) => {
    const value = String(text)
    return token ? value.split(encodeURIComponent(token)).join('***').split(token).join('***') : value
  }
  return { url, redact }
}

export function validGitRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(ref)
    && !ref.startsWith('-') && !ref.startsWith('/') && !ref.includes('..') && !ref.endsWith('.lock')
}

/** Read one file at `ref` (branch or commit SHA) with a shallow fetch into a temporary repository. */
export async function readRepoFile(repoFullName: string, ref: string, filePath: string, settings: Pick<AppSettings, 'giteaUrl' | 'giteaToken'>): Promise<RepoFile> {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoFullName)) return { ok: false, error: `Invalid repository name "${repoFullName}".` }
  if (!validGitRef(ref)) return { ok: false, error: `Invalid git ref "${ref}".` }
  if (!validDefinitionPath(filePath)) return { ok: false, error: `Invalid pipeline file path "${filePath}".` }
  const { url, redact } = repoCloneSource(settings, repoFullName)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-def-'))
  const git = (args: string[], maxBuffer = 1024 * 1024) => execFileAsync('git', args, {
    cwd: dir,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GCM_INTERACTIVE: 'never' },
    windowsHide: true,
  })
  try {
    await git(['init', '-q'])
    try {
      await git(['fetch', '-q', '--depth=1', '--no-tags', url, ref])
    } catch (error) {
      const detail = redact(error instanceof Error ? (error as Error & { stderr?: string }).stderr || error.message : error).trim().split('\n').slice(-1)[0]
      return { ok: false, error: `Could not fetch ${repoFullName} at "${ref}": ${detail || 'git fetch failed'}` }
    }
    const sha = (await git(['rev-parse', 'FETCH_HEAD'])).stdout.trim()
    try {
      const { stdout } = await git(['show', `FETCH_HEAD:${filePath}`], MAX_DEFINITION_BYTES + 1024)
      return { ok: true, content: stdout, sha }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/maxBuffer/i.test(message)) return { ok: false, error: `Pipeline file ${filePath} is larger than ${MAX_DEFINITION_BYTES / 1024} KB.` }
      return { ok: false, missing: true, error: `Pipeline file ${filePath} was not found in ${repoFullName} at ${sha.slice(0, 12)} (${ref}).` }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export interface ResolveInput {
  repoFullName: string
  ref: string
  environments?: string[]
  /** Published templates for `uses`/`extends`; omit to reject template references. */
  templates?: PipelineTemplate[]
}

/** Fetch and validate a pipeline's repository definition. Never falls back to the UI stages. */
export async function resolvePipelineDefinition(
  pipeline: Pick<Pipeline, 'definitionPath'>,
  input: ResolveInput,
  settings: Pick<AppSettings, 'giteaUrl' | 'giteaToken'>,
  reader: typeof readRepoFile = readRepoFile,
): Promise<ResolvedDefinition> {
  const filePath = pipeline.definitionPath?.trim() || DEFAULT_DEFINITION_PATH
  const file = await reader(input.repoFullName, input.ref, filePath, settings)
  if (!file.ok) return { ok: false, path: filePath, ref: input.ref, error: file.error }
  const spec = parsePipelineYaml(file.content, { environments: input.environments, templates: input.templates })
  if (!spec.ok) {
    return { ok: false, path: filePath, ref: input.ref, errors: spec.errors,
      error: `Invalid pipeline file at ${file.sha.slice(0, 12)}:\n${formatSpecErrors(spec.errors, filePath)}` }
  }
  return { ok: true, path: filePath, ref: input.ref, sha: file.sha, stages: spec.stages,
    ...(spec.runsOn ? { runsOn: spec.runsOn } : {}), ...(spec.executor ? { executor: spec.executor } : {}),
    ...(spec.templates ? { templates: spec.templates } : {}), ...(spec.warnings ? { warnings: spec.warnings } : {}) }
}
