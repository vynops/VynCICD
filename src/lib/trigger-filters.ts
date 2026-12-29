// Webhook trigger matching: provider payload parsing plus branch, tag, path and pull-request filters.
// Pure (no I/O) so it can be unit tested against provider payload shapes.
import type { GitProvider, Pipeline, PullRequestInfo } from '@/lib/data-store'

export type TriggerKind = 'push' | 'tag' | 'pull_request'

export interface TriggerEvent {
  kind: TriggerKind
  provider: GitProvider
  fullName: string           // repository receiving the event (the PR base repository for pull requests)
  ref: string                // branch name, tag name, or PR source branch
  commit: string             // head commit id (may be abbreviated on some providers)
  commitMessage: string
  author: string
  authorEmail: string
  changedFiles: string[] | null   // null when the provider does not report files or the list is truncated
  pullRequest?: PullRequestInfo
  untrusted?: boolean        // pull request from a fork
}

export type ParsedWebhook = { event: TriggerEvent } | { skip: string }

// ─── Globs ────────────────────────────────────────────────────────────────────

const regexCache = new Map<string, RegExp>()

/** `*` matches within one path segment, `**` across segments, `?` one character, `{a,b}` alternatives. */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob)
  if (cached) return cached
  let out = ''
  let inGroup = false
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') { i++; out += '(?:.*/)?' } else out += '.*'
      } else out += '[^/]*'
    } else if (c === '?') out += '[^/]'
    else if (c === '{' && !inGroup && glob.indexOf('}', i) > i) { inGroup = true; out += '(?:' }
    else if (c === '}' && inGroup) { inGroup = false; out += ')' }
    else if (c === ',' && inGroup) out += '|'
    else out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
  }
  const re = new RegExp(`^${out}$`)
  if (regexCache.size > 500) regexCache.clear()
  regexCache.set(glob, re)
  return re
}

export function globMatch(value: string, glob: string): boolean {
  return globToRegExp(glob.trim()).test(value)
}

/**
 * Matches a value against a pattern list. Patterns apply in order and the last match wins;
 * `!pattern` excludes. A list made only of exclusions starts from "everything matches".
 */
export function matchesPatterns(value: string, patterns: string[]): boolean {
  const list = patterns.map(p => p.trim()).filter(Boolean)
  if (!list.length) return true
  let matched = list.every(p => p.startsWith('!'))
  for (const p of list) {
    if (p.startsWith('!')) { if (globMatch(value, p.slice(1))) matched = false }
    else if (globMatch(value, p)) matched = true
  }
  return matched
}

// ─── Filters ──────────────────────────────────────────────────────────────────

type FilterFields = Pick<Pipeline, 'branch' | 'branches' | 'branchesIgnore' | 'paths' | 'pathsIgnore' | 'tags' | 'pullRequestTargets' | 'triggerOn' | 'enabled'>

export function branchMatches(p: Pick<Pipeline, 'branch' | 'branches' | 'branchesIgnore'>, branch: string): boolean {
  if (p.branchesIgnore?.length && p.branchesIgnore.some(g => g.trim() && globMatch(branch, g))) return false
  if (p.branches?.length) return matchesPatterns(branch, p.branches)
  const legacy = (p.branch ?? '').trim()
  if (!legacy || legacy === '*' || legacy === '**') return true
  return legacy === branch || globMatch(branch, legacy)
}

/** Unknown file lists (null or empty) always match, so missing provider data never suppresses a build. */
export function pathsMatch(p: Pick<Pipeline, 'paths' | 'pathsIgnore'>, files: string[] | null): boolean {
  if (!files || files.length === 0) return true
  const ignore = (p.pathsIgnore ?? []).filter(g => g.trim())
  const remaining = ignore.length ? files.filter(f => !ignore.some(g => globMatch(f, g))) : files
  if (!remaining.length) return false
  if (p.paths?.some(g => g.trim())) return remaining.some(f => matchesPatterns(f, p.paths!))
  return true
}

export function tagMatches(p: Pick<Pipeline, 'tags'>, tag: string): boolean {
  return p.tags?.some(g => g.trim()) ? matchesPatterns(tag, p.tags) : true
}

export function pullRequestTargetMatches(p: Pick<Pipeline, 'pullRequestTargets'>, target: string): boolean {
  return p.pullRequestTargets?.some(g => g.trim()) ? matchesPatterns(target, p.pullRequestTargets) : true
}

/** Whether an (already repository-matched) pipeline should run for the event. */
export function pipelineMatchesEvent(p: FilterFields, event: TriggerEvent): boolean {
  if (!p.enabled) return false
  if (event.kind === 'push') {
    return p.triggerOn.includes('push') && branchMatches(p, event.ref) && pathsMatch(p, event.changedFiles)
  }
  if (event.kind === 'tag') return p.triggerOn.includes('tag') && tagMatches(p, event.ref)
  return p.triggerOn.includes('pull_request')
    && pullRequestTargetMatches(p, event.pullRequest?.targetBranch ?? '')
    && pathsMatch(p, event.changedFiles)
}

// ─── Provider payloads ────────────────────────────────────────────────────────

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : [])
const ZERO_SHA = /^0+$/

function refKind(ref: string): { kind: 'push' | 'tag'; name: string } | null {
  if (ref.startsWith('refs/heads/')) return { kind: 'push', name: ref.slice('refs/heads/'.length) }
  if (ref.startsWith('refs/tags/')) return { kind: 'tag', name: ref.slice('refs/tags/'.length) }
  return null
}

/** Files added, modified or removed by push commits; null when unknown or the commit list is truncated. */
function commitFiles(commits: Obj[], truncated: boolean): string[] | null {
  if (truncated || !commits.length) return null
  const files = new Set<string>()
  let reported = false
  for (const c of commits) {
    for (const key of ['added', 'modified', 'removed']) {
      if (Array.isArray(c[key])) {
        reported = true
        for (const f of c[key] as unknown[]) if (typeof f === 'string') files.add(f)
      }
    }
  }
  return reported ? Array.from(files) : null
}

function author(c: Obj): { author: string; authorEmail: string } {
  const a = obj(c.author)
  return { author: str(a.name) || str(a.username) || 'unknown', authorEmail: str(a.email) }
}

const PUSH_COMMIT_LIMIT = 20 // GitHub and Gitea list at most 20 commits per push

function parseGithubLikePush(provider: GitProvider, payload: Obj): ParsedWebhook {
  const target = refKind(str(payload.ref))
  if (!target) return { skip: 'unsupported ref' }
  const after = str(payload.after)
  if (payload.deleted === true || (after && ZERO_SHA.test(after))) return { skip: 'ref deleted' }
  const commits = arr(payload.commits)
  const head = payload.head_commit ? obj(payload.head_commit) : commits[commits.length - 1] ?? {}
  return {
    event: {
      kind: target.kind,
      provider,
      fullName: str(obj(payload.repository).full_name),
      ref: target.name,
      commit: str(head.id) || after || 'unknown',
      commitMessage: str(head.message),
      ...author(head),
      changedFiles: target.kind === 'push' ? commitFiles(commits, commits.length >= PUSH_COMMIT_LIMIT) : null,
    },
  }
}

function parseGithubLikePullRequest(provider: GitProvider, payload: Obj, actions: string[]): ParsedWebhook {
  const action = str(payload.action)
  if (!actions.includes(action)) return { skip: `pull request action "${action}" does not build` }
  const pr = obj(payload.pull_request)
  const head = obj(pr.head)
  const base = obj(pr.base)
  const headRepo = str(obj(head.repo).full_name)
  const baseRepo = str(obj(base.repo).full_name) || str(obj(payload.repository).full_name)
  const user = obj(pr.user)
  return {
    event: {
      kind: 'pull_request',
      provider,
      fullName: str(obj(payload.repository).full_name) || baseRepo,
      ref: str(head.ref),
      commit: str(head.sha) || 'unknown',
      commitMessage: str(pr.title),
      author: str(user.login) || str(user.username) || 'unknown',
      authorEmail: str(user.email),
      changedFiles: null,
      pullRequest: {
        number: Number(pr.number ?? payload.number) || 0,
        url: str(pr.html_url) || undefined,
        title: str(pr.title).slice(0, 200) || undefined,
        targetBranch: str(base.ref),
        sourceRepo: headRepo || undefined,
      },
      untrusted: !headRepo || headRepo.toLowerCase() !== baseRepo.toLowerCase(),
    },
  }
}

export function parseGithubWebhook(event: string, payload: Obj): ParsedWebhook {
  if (event === 'push') return parseGithubLikePush('github', payload)
  if (event === 'pull_request') return parseGithubLikePullRequest('github', payload, ['opened', 'synchronize', 'reopened'])
  return { skip: `event "${event}" does not trigger builds` }
}

export function parseGiteaWebhook(event: string, payload: Obj): ParsedWebhook {
  if (event === 'push') return parseGithubLikePush('gitea', payload)
  if (event === 'pull_request') return parseGithubLikePullRequest('gitea', payload, ['opened', 'synchronized', 'synchronize', 'reopened'])
  return { skip: `event "${event}" does not trigger builds` }
}

export function parseGitlabWebhook(event: string, payload: Obj): ParsedWebhook {
  const project = obj(payload.project)
  const fullName = str(project.path_with_namespace) || str(payload.path_with_namespace)
  if (event === 'Push Hook' || event === 'Tag Push Hook') {
    const target = refKind(str(payload.ref))
    if (!target) return { skip: 'unsupported ref' }
    const after = str(payload.after)
    if (after && ZERO_SHA.test(after)) return { skip: 'ref deleted' }
    const commits = arr(payload.commits)
    const sha = str(payload.checkout_sha) || after
    const head = commits.find(c => str(c.id) === sha) ?? commits[commits.length - 1] ?? {}
    const total = Number(payload.total_commits_count ?? commits.length)
    const who = author(head)
    return {
      event: {
        kind: target.kind,
        provider: 'gitlab',
        fullName,
        ref: target.name,
        commit: sha || str(head.id) || 'unknown',
        commitMessage: str(head.message),
        author: who.author !== 'unknown' ? who.author : str(payload.user_name) || 'unknown',
        authorEmail: who.authorEmail || str(payload.user_email),
        changedFiles: target.kind === 'push' ? commitFiles(commits, total > commits.length) : null,
      },
    }
  }
  if (event === 'Merge Request Hook') {
    const attrs = obj(payload.object_attributes)
    const action = str(attrs.action)
    // "update" also fires for title/label edits; only rebuild when new commits arrived (oldrev present).
    const builds = action === 'open' || action === 'reopen' || (action === 'update' && Boolean(attrs.oldrev))
    if (!builds) return { skip: `merge request action "${action}" does not build` }
    const last = obj(attrs.last_commit)
    const user = obj(payload.user)
    const source = obj(attrs.source)
    const sourceRepo = str(source.path_with_namespace)
    const fork = attrs.source_project_id !== undefined && attrs.target_project_id !== undefined
      ? str(attrs.source_project_id) !== str(attrs.target_project_id)
      : Boolean(sourceRepo && sourceRepo !== fullName)
    return {
      event: {
        kind: 'pull_request',
        provider: 'gitlab',
        fullName: str(obj(attrs.target).path_with_namespace) || fullName,
        ref: str(attrs.source_branch),
        commit: str(last.id) || 'unknown',
        commitMessage: str(last.message) || str(attrs.title),
        author: str(obj(last.author).name) || str(user.name) || 'unknown',
        authorEmail: str(obj(last.author).email),
        changedFiles: null,
        pullRequest: {
          number: Number(attrs.iid) || 0,
          url: str(attrs.url) || undefined,
          title: str(attrs.title).slice(0, 200) || undefined,
          targetBranch: str(attrs.target_branch),
          sourceRepo: sourceRepo || undefined,
        },
        untrusted: fork,
      },
    }
  }
  return { skip: `event "${event}" does not trigger builds` }
}

function bitbucketAuthor(raw: Obj): { author: string; authorEmail: string } {
  const text = str(raw.raw)
  return {
    author: text.replace(/<.*>/, '').trim() || str(obj(raw.user).display_name) || 'unknown',
    authorEmail: text.match(/<([^>]+)>/)?.[1] ?? '',
  }
}

export function parseBitbucketWebhook(event: string, payload: Obj): ParsedWebhook {
  const fullName = str(obj(payload.repository).full_name)
  if (event === 'repo:push') {
    const change = arr(obj(payload.push).changes).find(c => c.new)
    if (!change) return { skip: 'ref deleted' }
    const next = obj(change.new)
    const kind = next.type === 'tag' ? 'tag' : next.type === 'branch' || next.type === 'named_branch' ? 'push' : null
    if (!kind) return { skip: 'unsupported ref' }
    const head = arr(change.commits)[0] ?? obj(next.target)
    return {
      event: {
        kind, provider: 'bitbucket', fullName,
        ref: str(next.name),
        commit: str(head.hash) || str(obj(next.target).hash) || 'unknown',
        commitMessage: str(head.message),
        ...bitbucketAuthor(obj(head.author)),
        changedFiles: null, // Bitbucket push payloads do not list files
      },
    }
  }
  if (event === 'pullrequest:created' || event === 'pullrequest:updated') {
    const pr = obj(payload.pullrequest)
    const source = obj(pr.source)
    const destination = obj(pr.destination)
    const sourceRepo = str(obj(source.repository).full_name)
    const targetRepo = str(obj(destination.repository).full_name) || fullName
    // Bitbucket sends abbreviated hashes, so a fork's commit cannot be pinned and fetched from the base repository.
    if (sourceRepo && sourceRepo.toLowerCase() !== targetRepo.toLowerCase()) return { skip: 'pull requests from forks are not built for Bitbucket' }
    const who = obj(pr.author)
    return {
      event: {
        kind: 'pull_request', provider: 'bitbucket', fullName: targetRepo,
        ref: str(obj(source.branch).name),
        commit: str(obj(source.commit).hash) || 'unknown',
        commitMessage: str(pr.title),
        author: str(who.display_name) || str(who.nickname) || 'unknown',
        authorEmail: '',
        changedFiles: null,
        pullRequest: {
          number: Number(pr.id) || 0,
          url: str(obj(obj(pr.links).html).href) || undefined,
          title: str(pr.title).slice(0, 200) || undefined,
          targetBranch: str(obj(destination.branch).name),
          sourceRepo: sourceRepo || undefined,
        },
        untrusted: false,
      },
    }
  }
  return { skip: `event "${event}" does not trigger builds` }
}

// ─── Pipeline input ───────────────────────────────────────────────────────────

export const TRIGGER_LIST_FIELDS = ['branches', 'branchesIgnore', 'paths', 'pathsIgnore', 'tags', 'pullRequestTargets'] as const
export type TriggerListField = typeof TRIGGER_LIST_FIELDS[number]

/** Validates glob list fields from request input. Returns normalised values (undefined clears a field). */
export function parseTriggerLists(body: Record<string, unknown>): { value: Partial<Record<TriggerListField, string[] | undefined>> } | { error: string } {
  const value: Partial<Record<TriggerListField, string[] | undefined>> = {}
  for (const field of TRIGGER_LIST_FIELDS) {
    if (!(field in body)) continue
    const raw = body[field]
    if (raw === null || raw === undefined) { value[field] = undefined; continue }
    const items = typeof raw === 'string' ? raw.split(/[\n,]/) : raw
    if (!Array.isArray(items) || items.some(i => typeof i !== 'string')) return { error: `${field} must be a list of glob patterns.` }
    const list = Array.from(new Set((items as string[]).map(i => i.trim()).filter(Boolean)))
    if (list.length > 100) return { error: `${field} accepts at most 100 patterns.` }
    const bad = list.find(i => i.length > 200 || /[\u0000-\u001f]/.test(i))
    if (bad !== undefined) return { error: `${field} contains an invalid pattern.` }
    value[field] = list.length ? list : undefined
  }
  return { value }
}
