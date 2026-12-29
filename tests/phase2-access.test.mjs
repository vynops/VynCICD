import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } = require('jose')
const root = fileURLToPath(new URL('..', import.meta.url))

function load(relativePath, mocks = {}) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

const filters = load('src/lib/trigger-filters.ts')
const access = load('src/lib/access.ts')

// ─── Trigger filters ─────────────────────────────────────────────────────────

test('globs support *, **, ?, {a,b} and negation with last-match-wins', () => {
  const { globMatch, matchesPatterns } = filters
  assert.equal(globMatch('release/1.2', 'release/*'), true)
  assert.equal(globMatch('release/1/hotfix', 'release/*'), false)
  assert.equal(globMatch('release/1/hotfix', 'release/**'), true)
  assert.equal(globMatch('src/a/b.ts', '**/*.ts'), true)
  assert.equal(globMatch('b.ts', '**/*.ts'), true, '**/ also matches the top level')
  assert.equal(globMatch('v1', 'v?'), true)
  assert.equal(globMatch('main', '{main,develop}'), true)
  assert.equal(globMatch('feature', '{main,develop}'), false)
  assert.equal(globMatch('a.b', 'a.b'), true)
  assert.equal(globMatch('axb', 'a.b'), false, 'regex metacharacters are literal')
  assert.equal(matchesPatterns('feature/x', ['feature/**', '!feature/wip-*']), true)
  assert.equal(matchesPatterns('feature/wip-1', ['feature/**', '!feature/wip-*']), false)
  assert.equal(matchesPatterns('anything', ['!docs/**']), true, 'only-negations start from matched')
  assert.equal(matchesPatterns('docs/x', ['!docs/**']), false)
})

test('branch filters: legacy branch field keeps working and lists/ignores take precedence', () => {
  const { branchMatches } = filters
  assert.equal(branchMatches({ branch: 'main' }, 'main'), true)
  assert.equal(branchMatches({ branch: 'main' }, 'develop'), false)
  assert.equal(branchMatches({ branch: '**' }, 'any/thing'), true)
  assert.equal(branchMatches({ branch: '' }, 'x'), true)
  assert.equal(branchMatches({ branch: 'release/*' }, 'release/2'), true)
  assert.equal(branchMatches({ branch: 'main', branches: ['develop', 'release/**'] }, 'release/a/b'), true)
  assert.equal(branchMatches({ branch: 'main', branches: ['develop'] }, 'main'), false, 'branches replaces the legacy field')
  assert.equal(branchMatches({ branch: '**', branchesIgnore: ['dependabot/**'] }, 'dependabot/npm/x'), false)
  assert.equal(branchMatches({ branch: '**', branches: ['**'], branchesIgnore: ['tmp'] }, 'tmp'), false)
})

test('path filters: unknown lists match, ignores remove files, paths require a remaining match', () => {
  const { pathsMatch } = filters
  assert.equal(pathsMatch({ paths: ['src/**'] }, null), true, 'missing file list never suppresses a build')
  assert.equal(pathsMatch({ paths: ['src/**'] }, []), true)
  assert.equal(pathsMatch({ paths: ['src/**'] }, ['README.md']), false)
  assert.equal(pathsMatch({ paths: ['src/**'] }, ['README.md', 'src/a.ts']), true)
  assert.equal(pathsMatch({ pathsIgnore: ['docs/**', '**/*.md'] }, ['docs/x.md', 'README.md']), false)
  assert.equal(pathsMatch({ pathsIgnore: ['docs/**'] }, ['docs/x.md', 'src/a.ts']), true)
  assert.equal(pathsMatch({ paths: ['src/**'], pathsIgnore: ['src/generated/**'] }, ['src/generated/a.ts']), false)
  assert.equal(pathsMatch({}, ['anything']), true)
})

const basePipeline = { id: 'p1', name: 'P', enabled: true, branch: 'main', triggerOn: ['push'], stages: [] }

function githubPush(overrides = {}) {
  return {
    ref: 'refs/heads/main',
    after: 'a'.repeat(40),
    repository: { full_name: 'org/app' },
    head_commit: { id: 'a'.repeat(40), message: 'msg', author: { name: 'Dev', email: 'dev@x.io' } },
    commits: [
      { id: '1', added: ['src/new.ts'], modified: ['README.md'], removed: [] },
      { id: 'a'.repeat(40), added: [], modified: ['src/app.ts'], removed: ['old.txt'] },
    ],
    ...overrides,
  }
}

test('GitHub and Gitea push payloads expose changed files, truncate at 20 commits and skip deletions', () => {
  for (const parse of [filters.parseGithubWebhook, filters.parseGiteaWebhook]) {
    const { event } = parse('push', githubPush())
    assert.equal(event.kind, 'push')
    assert.equal(event.ref, 'main')
    assert.equal(event.fullName, 'org/app')
    assert.deepEqual(event.changedFiles.sort(), ['README.md', 'old.txt', 'src/app.ts', 'src/new.ts'])
    assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, paths: ['src/**'] }, event), true)
    assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, paths: ['docs/**'] }, event), false)

    const many = Array.from({ length: 20 }, (_, i) => ({ id: String(i), modified: ['README.md'] }))
    const truncated = parse('push', githubPush({ commits: many })).event
    assert.equal(truncated.changedFiles, null)
    assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, paths: ['docs/**'] }, truncated), true, 'truncated lists match')

    assert.ok('skip' in parse('push', githubPush({ deleted: true, after: '0'.repeat(40) })))
  }
})

test('tag pushes only trigger pipelines with the tag trigger and matching tag patterns', () => {
  const { event } = filters.parseGithubWebhook('push', githubPush({ ref: 'refs/tags/v1.2.0' }))
  assert.equal(event.kind, 'tag')
  assert.equal(event.ref, 'v1.2.0')
  assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, branch: '**' }, event), false, 'push-only pipelines ignore tags')
  assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, triggerOn: ['tag'] }, event), true)
  assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, triggerOn: ['tag'], tags: ['v*'] }, event), true)
  assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, triggerOn: ['tag'], tags: ['release-*'] }, event), false)
})

function githubPr(action, headRepo = 'org/app') {
  return {
    action,
    number: 7,
    repository: { full_name: 'org/app' },
    pull_request: {
      number: 7, title: 'Add feature', html_url: 'https://github.com/org/app/pull/7', user: { login: 'dev' },
      head: { ref: 'feature/x', sha: 'b'.repeat(40), repo: headRepo ? { full_name: headRepo } : null },
      base: { ref: 'main', repo: { full_name: 'org/app' } },
    },
  }
}

test('GitHub and Gitea pull requests build on open/sync/reopen and flag forks as untrusted', () => {
  const { event } = filters.parseGithubWebhook('pull_request', githubPr('synchronize'))
  assert.equal(event.kind, 'pull_request')
  assert.equal(event.ref, 'feature/x')
  assert.equal(event.commit, 'b'.repeat(40))
  assert.deepEqual(event.pullRequest, { number: 7, url: 'https://github.com/org/app/pull/7', title: 'Add feature', targetBranch: 'main', sourceRepo: 'org/app' })
  assert.equal(event.untrusted, false)
  assert.ok('skip' in filters.parseGithubWebhook('pull_request', githubPr('closed')))
  assert.ok('skip' in filters.parseGithubWebhook('pull_request', githubPr('labeled')))
  assert.equal(filters.parseGithubWebhook('pull_request', githubPr('opened', 'fork/app')).event.untrusted, true)
  assert.equal(filters.parseGithubWebhook('pull_request', githubPr('opened', null)).event.untrusted, true, 'deleted head repo is untrusted')
  assert.equal(filters.parseGiteaWebhook('pull_request', githubPr('synchronized')).event.kind, 'pull_request')

  const pr = { ...basePipeline, triggerOn: ['pull_request'] }
  assert.equal(filters.pipelineMatchesEvent(pr, event), true)
  assert.equal(filters.pipelineMatchesEvent({ ...pr, pullRequestTargets: ['release/**'] }, event), false)
  assert.equal(filters.pipelineMatchesEvent({ ...pr, pullRequestTargets: ['main'] }, event), true)
  assert.equal(filters.pipelineMatchesEvent(basePipeline, event), false, 'push-only pipelines ignore PRs')
})

test('GitLab push, tag and merge request payloads', () => {
  const push = filters.parseGitlabWebhook('Push Hook', {
    ref: 'refs/heads/develop', after: 'c'.repeat(40), checkout_sha: 'c'.repeat(40), total_commits_count: 1, user_name: 'Dev',
    project: { path_with_namespace: 'grp/app' },
    commits: [{ id: 'c'.repeat(40), message: 'm', author: { name: 'Dev', email: 'd@x' }, added: ['a.go'], modified: [], removed: [] }],
  }).event
  assert.equal(push.ref, 'develop')
  assert.deepEqual(push.changedFiles, ['a.go'])
  const truncated = filters.parseGitlabWebhook('Push Hook', {
    ref: 'refs/heads/develop', after: 'c'.repeat(40), total_commits_count: 30, project: { path_with_namespace: 'grp/app' },
    commits: [{ id: 'c'.repeat(40), added: ['a.go'] }],
  }).event
  assert.equal(truncated.changedFiles, null)
  assert.equal(filters.parseGitlabWebhook('Tag Push Hook', { ref: 'refs/tags/v2', after: 'd'.repeat(40), project: { path_with_namespace: 'grp/app' }, commits: [] }).event.kind, 'tag')
  assert.ok('skip' in filters.parseGitlabWebhook('Push Hook', { ref: 'refs/heads/x', after: '0'.repeat(40), project: {} }))

  const mr = (attrs) => filters.parseGitlabWebhook('Merge Request Hook', {
    project: { path_with_namespace: 'grp/app' }, user: { name: 'Dev' },
    object_attributes: {
      iid: 3, title: 'MR', url: 'https://gitlab/grp/app/-/merge_requests/3', source_branch: 'feat', target_branch: 'main',
      source_project_id: 1, target_project_id: 1, last_commit: { id: 'e'.repeat(40), message: 'm' },
      source: { path_with_namespace: 'grp/app' }, target: { path_with_namespace: 'grp/app' }, ...attrs,
    },
  })
  const opened = mr({ action: 'open' }).event
  assert.equal(opened.kind, 'pull_request')
  assert.equal(opened.pullRequest.number, 3)
  assert.equal(opened.pullRequest.targetBranch, 'main')
  assert.equal(opened.untrusted, false)
  assert.ok('skip' in mr({ action: 'update' }), 'metadata-only updates do not build')
  assert.ok('event' in mr({ action: 'update', oldrev: 'f'.repeat(40) }))
  assert.ok('skip' in mr({ action: 'merge' }))
  assert.equal(mr({ action: 'open', source_project_id: 9, source: { path_with_namespace: 'fork/app' } }).event.untrusted, true)
})

test('Bitbucket pushes report no files (always match paths) and fork PRs are skipped', () => {
  const push = filters.parseBitbucketWebhook('repo:push', {
    repository: { full_name: 'team/app' },
    push: { changes: [{ new: { type: 'branch', name: 'main', target: { hash: 'abc' } }, commits: [{ hash: 'abc123', message: 'm', author: { raw: 'Dev <dev@x.io>' } }] }] },
  }).event
  assert.equal(push.kind, 'push')
  assert.equal(push.authorEmail, 'dev@x.io')
  assert.equal(push.changedFiles, null)
  assert.equal(filters.pipelineMatchesEvent({ ...basePipeline, paths: ['docs/**'] }, push), true)
  assert.ok('skip' in filters.parseBitbucketWebhook('repo:push', { repository: { full_name: 'team/app' }, push: { changes: [{ new: null, old: {} }] } }))

  const pr = (sourceRepo) => filters.parseBitbucketWebhook('pullrequest:updated', {
    repository: { full_name: 'team/app' },
    pullrequest: {
      id: 5, title: 'T', links: { html: { href: 'https://bitbucket.org/team/app/pull-requests/5' } },
      source: { branch: { name: 'feat' }, commit: { hash: 'abc123' }, repository: { full_name: sourceRepo } },
      destination: { branch: { name: 'main' }, repository: { full_name: 'team/app' } },
    },
  })
  assert.equal(pr('team/app').event.pullRequest.targetBranch, 'main')
  assert.ok('skip' in pr('someone/fork'))
})

test('trigger list input accepts arrays or newline text and clears when empty', () => {
  const parsed = filters.parseTriggerLists({ branches: 'main\n release/** ,develop', paths: [], tags: ['v*'] })
  assert.deepEqual(parsed.value.branches, ['main', 'release/**', 'develop'])
  assert.equal(parsed.value.paths, undefined)
  assert.ok('paths' in parsed.value)
  assert.deepEqual(parsed.value.tags, ['v*'])
  assert.ok('error' in filters.parseTriggerLists({ branches: 42 }))
})

// ─── Webhook dispatch ────────────────────────────────────────────────────────

function webhookHarness(pipelines) {
  const runs = []
  const audits = []
  const mocks = {
    '@/lib/data-store': {
      loadRepos: () => [{ id: 'r1', fullName: 'org/app', cloneUrl: 'https://example.invalid/org/app.git', webhookActive: true }],
      saveRepos() {},
      loadPipelines: () => pipelines,
      savePipelines() {},
      addRun: input => { const run = { id: `run-${runs.length + 1}`, ...input }; runs.push(run); return run },
      updateRun: (id, patch) => Object.assign(runs.find(r => r.id === id) ?? {}, patch),
    },
    '@/lib/settings-store': { getSettings: () => ({ defaultTimeoutMinutes: 5, defaultRetryCount: 0 }) },
    '@/lib/audit-store': { recordAuditBestEffort: (...args) => audits.push(args) },
    '@/lib/jenkins': { triggerJenkinsJob: async () => { throw new Error('must not start Jenkins') } },
    '@/lib/argocd': { syncArgoApplication: async () => { throw new Error('must not sync Argo CD') } },
  }
  return { runs, audits, utils: load('src/lib/webhook-utils.ts', mocks) }
}

test('fork pull requests create untrusted runs with deploy stages skipped; Jenkins pipelines are not started', async () => {
  const stages = [{ name: 'test', type: 'test', run: 'npm test' }, { name: 'deploy', type: 'deploy', environment: 'prod' }]
  const h = webhookHarness([
    { ...basePipeline, repoId: 'r1', triggerOn: ['pull_request'], stages },
    { ...basePipeline, id: 'p2', repoId: 'r1', triggerOn: ['pull_request'], executionMode: 'jenkinsfile', jenkinsJob: 'job' },
    { ...basePipeline, id: 'p3', repoId: 'r1', triggerOn: ['push'], stages },
  ])
  const { event } = filters.parseGithubWebhook('pull_request', githubPr('opened', 'fork/app'))
  const created = await h.utils.processWebhookEvent(event)
  assert.equal(created.length, 1)
  const run = h.runs[0]
  assert.equal(run.trigger, 'pull_request')
  assert.equal(run.untrusted, true)
  assert.equal(run.branch, 'feature/x')
  assert.equal(run.commitSha, 'b'.repeat(40))
  assert.equal(run.pullRequest.number, 7)
  assert.equal(run.stages.find(s => s.name === 'deploy').status, 'skipped')
  assert.equal(run.stages.find(s => s.name === 'test').status, 'pending')
  assert.ok(h.audits.some(a => a[2] === 'denied' && /untrusted_pull_request/.test(a[3])))

  const sameRepo = filters.parseGithubWebhook('pull_request', githubPr('opened')).event
  await h.utils.processWebhookEvent(sameRepo)
  const trusted = h.runs.find(r => r.id !== run.id && r.pipelineId === 'p1')
  assert.equal(trusted.untrusted, undefined)
  assert.equal(trusted.stages.find(s => s.name === 'deploy').status, 'pending')
})

test('webhook routes still reject bad signatures', async () => {
  const secret = 'whsec'
  const h = webhookHarness([{ ...basePipeline, repoId: 'r1' }])
  const mocks = {
    '@/lib/webhook-utils': h.utils,
    '@/lib/settings-store': { getSettings: () => ({ webhookSecret: secret, githubWebhookSecret: secret }) },
    '@/lib/server-secrets': { webhookSecret: () => secret, getWebhookSecret: () => secret },
  }
  const route = load('src/app/api/webhooks/github/route.ts', mocks)
  const body = JSON.stringify(githubPush())
  const bad = await route.POST(new Request('http://x/api/webhooks/github', {
    method: 'POST', body, headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
  }))
  assert.equal(bad.status, 401)
  assert.equal(h.runs.length, 0)

  const prBody = JSON.stringify(githubPr('opened'))
  const sig = 'sha256=' + require('node:crypto').createHmac('sha256', secret).update(prBody).digest('hex')
  const signed = await route.POST(new Request('http://x/api/webhooks/github', {
    method: 'POST', body: prBody, headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': sig },
  }))
  assert.equal(signed.status, 200, 'push-only pipeline acknowledges without building')
  assert.equal(h.runs.length, 0)
})

// ─── Access decisions ────────────────────────────────────────────────────────

const users = [{ id: 'u-dev', email: 'Dev@Example.com' }, { id: 'u-other', email: 'other@example.com' }]
const teamRefs = access.resolveTeamRefs([
  { id: 't-pay', name: 'payments', members: ['u-dev'] },
  { id: 't-ops', name: 'ops', members: ['ops@example.com'], syncedMembers: ['u-other'] },
], users)

test('team refs resolve members by id and email, including IdP-synced members', () => {
  assert.equal(access.isTeamMember({ id: 'u-dev', email: 'dev@example.com' }, ['t-pay'], teamRefs), true)
  assert.equal(access.isTeamMember({ id: 'x', email: 'DEV@example.com' }, ['t-pay'], teamRefs), true)
  assert.equal(access.isTeamMember({ id: 'u-other', email: 'other@example.com' }, ['t-ops'], teamRefs), true)
  assert.equal(access.isTeamMember({ id: 'u-other', email: 'other@example.com' }, ['t-pay'], teamRefs), false)
  assert.deepEqual(access.teamEmails(['t-ops'], teamRefs).sort(), ['ops@example.com', 'other@example.com'])
})

test('pipeline ownership: admins always, owners only when set, viewers never', () => {
  const owned = { name: 'api', ownerTeams: ['t-pay'] }
  const admin = { id: 'a', email: 'a@x', role: 'admin' }
  const dev = { id: 'u-dev', email: 'dev@example.com', role: 'editor' }
  const other = { id: 'u-other', email: 'other@example.com', role: 'editor' }
  const viewer = { id: 'u-dev', email: 'dev@example.com', role: 'viewer' }
  assert.equal(access.pipelineEditProblem(admin, owned, teamRefs), null)
  assert.equal(access.pipelineEditProblem(dev, owned, teamRefs), null)
  assert.match(access.pipelineEditProblem(other, owned, teamRefs), /owned by payments/)
  assert.match(access.pipelineEditProblem(viewer, owned, teamRefs), /read-only/)
  assert.equal(access.pipelineEditProblem(other, { name: 'legacy' }, teamRefs), null, 'unowned pipelines keep role rules')
  assert.equal(access.usesTeams({}, [{ name: 'dev' }]), false)
})

test('deploy teams restrict manual deploys into an environment', () => {
  const pipeline = { stages: [{ name: 'd', type: 'deploy', environment: 'prod' }] }
  const envs = [{ name: 'prod', deployTeams: ['t-ops'] }, { name: 'dev' }]
  assert.match(access.deployAccessProblem({ id: 'u-dev', email: 'dev@example.com', role: 'editor' }, pipeline, envs, teamRefs), /members of ops can deploy to "prod"/)
  assert.equal(access.deployAccessProblem({ id: 'u-other', email: 'other@example.com', role: 'editor' }, pipeline, envs, teamRefs), null)
  assert.equal(access.deployAccessProblem({ id: 'a', email: 'a@x', role: 'admin' }, pipeline, envs, teamRefs), null)
  assert.equal(access.deployAccessProblem({ id: 'u-dev', email: 'dev@example.com', role: 'editor' }, { stages: [{ name: 'd', type: 'deploy', environment: 'dev' }] }, envs, teamRefs), null)
})

test('approver teams extend the explicit approver list for gated stages', () => {
  const approvals = load('src/lib/approvals.ts')
  const stage = { name: 'deploy', type: 'deploy', environment: 'prod' }
  const envs = [{ name: 'prod', requiresApproval: true, approvers: ['Lead@x.io'], approverTeams: ['t-pay'] }]
  assert.deepEqual(approvals.stageApprovers(stage, envs, teamRefs).sort(), ['dev@example.com', 'lead@x.io'])
  assert.equal(approvals.canApprove({ email: 'dev@example.com', role: 'viewer' }, stage, envs, teamRefs), true)
  assert.equal(approvals.canApprove({ email: 'other@example.com', role: 'admin' }, stage, envs, teamRefs), false)
  assert.deepEqual(approvals.stageApprovers(stage, envs), ['lead@x.io'], 'without team refs the old behaviour holds')
})

test('a deploy skipped on a fork pull request run does not block later stages behind its gate', () => {
  const approvals = load('src/lib/approvals.ts')
  const envs = [{ name: 'prod', requiresApproval: true, approvers: ['lead@x.io'] }]
  const stages = [
    { name: 'build', type: 'build', status: 'success' },
    { name: 'deploy', type: 'deploy', environment: 'prod', status: 'skipped' },
    { name: 'e2e', type: 'test', status: 'pending' },
  ]
  assert.equal(approvals.earlierStagesClear({ trigger: 'pull_request', untrusted: true, stages }, 2, envs), true)
  assert.equal(approvals.earlierStagesClear({ trigger: 'pull_request', stages }, 2, envs), false, 'trusted runs keep the gate')
})

function triggerRoute(user, pipeline, environments, teams) {
  const runs = []
  const route = load('src/app/api/pipelines/[id]/trigger/route.ts', {
    '@/lib/auth': { requireRole: async () => user },
    '@/lib/audit-store': { recordAuditBestEffort() {} },
    '@/lib/team-store': { loadTeamRefs: () => teams },
    '@/lib/clusters': { deployStageProblems: () => [] },
    '@/lib/data-store': {
      loadPipelines: () => [pipeline], savePipelines() {}, loadEnvironments: () => environments,
      loadRepos: () => [{ id: 'r1', fullName: 'org/app' }],
      addRun: input => { const run = { id: 'run-1', ...input }; runs.push(run); return run },
      updateRun: (_id, patch) => Object.assign(runs[0], patch),
    },
    '@/lib/settings-store': { getSettings: () => ({ defaultTimeoutMinutes: 5, defaultRetryCount: 0 }) },
    '@/lib/jenkins': { triggerJenkinsJob() {} },
    '@/lib/argocd': { syncArgoApplication() {} },
  })
  return { runs, call: () => route.POST(new Request('http://x/api/pipelines/p1/trigger', { method: 'POST' }), { params: Promise.resolve({ id: 'p1' }) }) }
}

test('manual trigger enforces owner teams and deploy teams with 403s', async () => {
  const pipeline = { ...basePipeline, repoId: 'r1', repoFullName: 'org/app', ownerTeams: ['t-pay'], stages: [{ name: 'deploy', type: 'deploy', environment: 'prod' }] }
  const envs = [{ name: 'prod', deployTeams: ['t-ops'] }]
  const outsider = triggerRoute({ id: 'u-other', email: 'other@example.com', role: 'editor' }, pipeline, envs, teamRefs)
  const denied = await outsider.call()
  assert.equal(denied.status, 403)
  assert.match((await denied.json()).error, /owned by payments/)

  const owner = triggerRoute({ id: 'u-dev', email: 'dev@example.com', role: 'editor' }, pipeline, envs, teamRefs)
  const noDeploy = await owner.call()
  assert.equal(noDeploy.status, 403)
  assert.match((await noDeploy.json()).error, /deploy to "prod"/)

  const allowed = triggerRoute({ id: 'u-dev', email: 'dev@example.com', role: 'editor' }, { ...pipeline, branch: 'release/*' }, [{ name: 'prod', deployTeams: ['t-pay'] }], teamRefs)
  const ok = await allowed.call()
  assert.ok(ok.status < 300, `expected success, got ${ok.status}`)
  assert.equal(allowed.runs[0].branch, 'main', 'glob branches fall back to main for manual runs')
})

// ─── Untrusted runs at the runner endpoints ──────────────────────────────────

function runnerHarness(run) {
  const state = { run }
  const mocks = {
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/auth': { requireRole: async () => ({ id: 'a', email: 'a@x', role: 'admin' }) },
    '@/lib/audit-store': { recordAuditBestEffort() {} },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
    '@/lib/clusters': { resolveDeployTarget: () => ({ ok: false }) },
    '@/lib/vault-store': { secretsForRun: () => ({ pipeline: { TOKEN: 'super-secret' }, environments: {} }) },
    '@/lib/data-store': {
      loadRuns: () => [state.run],
      loadEnvironments: () => [],
      loadPipelines: () => [],
      savePipelines() {},
      addDeployment: () => ({ id: 'd1' }),
      updateRun: (_id, patch) => (state.run = { ...state.run, ...patch }),
    },
  }
  const headers = new Headers({ 'x-runner-token': 'runner' })
  return {
    state,
    vault: stage => load('src/app/api/runner/vault/route.ts', mocks).GET({ headers, nextUrl: new URL(`http://x/api/runner/vault?runId=run-1&stage=${stage}`) }),
    report: (stage, status) => load('src/app/api/runs/[id]/stage/route.ts', mocks).POST({ headers, json: async () => ({ stage, status }) }, { params: Promise.resolve({ id: 'run-1' }) }),
  }
}

const runBase = {
  id: 'run-1', pipelineId: 'p1', pipelineName: 'P', repoFullName: 'org/app', branch: 'feat', commit: 'abc', commitMessage: '',
  author: 'a', authorEmail: '', trigger: 'pull_request', status: 'running', startedAt: new Date().toISOString(),
}

test('untrusted runs receive no vault variables and cannot run deploy stages', async () => {
  const h = runnerHarness({ ...runBase, untrusted: true, stages: [
    { name: 'test', type: 'test', status: 'running', logs: [], retries: 0 },
    { name: 'deploy', type: 'deploy', environment: 'prod', status: 'skipped', logs: [], retries: 0 },
  ] })
  const vault = await h.vault('test')
  assert.equal(vault.status, 200)
  assert.deepEqual(await vault.json(), { variables: {} })
  const refused = await h.report('deploy', 'running')
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'untrusted_run')

  const trusted = runnerHarness({ ...runBase, stages: [{ name: 'test', type: 'test', status: 'running', logs: [], retries: 0 }] })
  assert.deepEqual(await (await trusted.vault('test')).json(), { variables: { TOKEN: 'super-secret' } })
})

// ─── OIDC ────────────────────────────────────────────────────────────────────

const oidc = load('src/lib/oidc.ts')
const ISSUER = 'https://idp.example.com/realms/main'

async function keyMaterial() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  return { privateKey, keys: createLocalJWKSet({ keys: [jwk] }) }
}

function idToken(privateKey, claims = {}, { issuer = ISSUER, audience = 'vyncicd', exp = '5m', alg = 'RS256' } = {}) {
  return new SignJWT({ nonce: 'n-1', email: 'dev@example.com', email_verified: true, ...claims })
    .setProtectedHeader({ alg, kid: 'k1' })
    .setSubject('sub-123').setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime(exp)
    .sign(privateKey)
}

test('ID tokens are validated against a JWKS: issuer, audience, nonce, expiry and algorithm', async () => {
  const { privateKey, keys } = await keyMaterial()
  const opts = { issuer: ISSUER, clientId: 'vyncicd', nonce: 'n-1', keys }
  const payload = await oidc.verifyIdToken(await idToken(privateKey), opts)
  assert.equal(payload.sub, 'sub-123')

  const rejects = async (token, pattern) => {
    await assert.rejects(oidc.verifyIdToken(await token, opts), err => err.code === 'invalid_id_token' && (!pattern || pattern.test(err.message)))
  }
  await rejects(idToken(privateKey, { nonce: 'other' }), /nonce/)
  await rejects(idToken(privateKey, {}, { audience: 'someone-else' }))
  await rejects(idToken(privateKey, {}, { issuer: 'https://evil.example.com' }))
  await rejects(idToken(privateKey, {}, { exp: Math.floor(Date.now() / 1000) - 3600 }))
  await rejects(idToken(privateKey, { azp: 'other' }, { audience: ['vyncicd', 'other'] }), /authorized party/)
  const other = await keyMaterial()
  await rejects(idToken(other.privateKey), null)
  const hs = new SignJWT({ nonce: 'n-1' }).setProtectedHeader({ alg: 'HS256', kid: 'k1' }).setSubject('s').setIssuer(ISSUER)
    .setAudience('vyncicd').setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode('shared-secret-shared-secret-shared'))
  await rejects(hs, null)
})

test('flow cookie round-trips, rejects tampering and confines returnTo to local paths', async () => {
  const flow = oidc.newFlow('/runs?x=1')
  const sealed = await oidc.sealFlow(flow, 'flow-secret-flow-secret-flow-secret')
  assert.deepEqual(await oidc.openFlow(sealed, 'flow-secret-flow-secret-flow-secret'), flow)
  assert.equal(await oidc.openFlow(sealed, 'different-secret-different-secret'), null)
  assert.equal(await oidc.openFlow(`${sealed}x`, 'flow-secret-flow-secret-flow-secret'), null)
  assert.equal(oidc.safeReturnTo('//evil.example.com'), '/')
  assert.equal(oidc.safeReturnTo('https://evil.example.com'), '/')
  assert.equal(oidc.safeReturnTo('/api/settings'), '/')
  const url = new URL(oidc.authorizationUrl({ authorization_endpoint: `${ISSUER}/auth` }, {
    oidcClientId: 'vyncicd', publicUrl: 'https://ci.example.com/', oidcScopes: 'openid email',
  }, flow))
  assert.equal(url.searchParams.get('redirect_uri'), 'https://ci.example.com/api/auth/oidc/callback')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), oidc.pkceChallenge(flow.verifier))
  assert.equal(url.searchParams.get('state'), flow.state)
})

test('discovery requires a matching issuer and secure endpoints', async () => {
  const doc = { issuer: `${ISSUER}-d`, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/certs` }
  const fetchJson = body => async () => new Response(JSON.stringify(body), { status: 200 })
  assert.equal((await oidc.discover(`${ISSUER}-d`, fetchJson(doc))).token_endpoint, `${ISSUER}/token`)
  await assert.rejects(oidc.discover(`${ISSUER}-e`, fetchJson({ ...doc, issuer: 'https://other' })))
  await assert.rejects(oidc.discover(`${ISSUER}-f`, fetchJson({ ...doc, issuer: `${ISSUER}-f`, token_endpoint: 'http://idp.example.com/token' })))
})

test('identity extraction, domain allow-list and group role mapping', () => {
  const identity = oidc.extractIdentity({ sub: 's', preferred_username: 'Dev@Example.com', realm_access: { roles: ['vyncicd-admins'] } }, { groups: ['devs'] }, 'realm_access.roles')
  assert.equal(identity.email, 'dev@example.com')
  assert.deepEqual(identity.groups, ['vyncicd-admins'])
  assert.throws(() => oidc.extractIdentity({ sub: 's' }, {}, 'groups'), err => err.code === 'missing_email')
  assert.equal(oidc.extractIdentity({ sub: 's', email: 'a@b.io' }, { sub: 'different', groups: ['x'] }, 'groups').groups.length, 0, 'userinfo for another subject is ignored')
  assert.equal(oidc.emailDomainAllowed('a@corp.io', 'corp.io, @other.io'), true)
  assert.equal(oidc.emailDomainAllowed('a@evil.io', 'corp.io'), false)
  assert.equal(oidc.emailDomainAllowed('a@any.io', ''), true)
  const mapping = 'vyncicd-admins=admin\nvyncicd-devs=editor'
  assert.equal(oidc.mappedRole(['vyncicd-devs', 'VYNCICD-ADMINS'], mapping, 'viewer'), 'admin')
  assert.equal(oidc.mappedRole(['vyncicd-devs'], mapping, 'viewer'), 'editor')
  assert.equal(oidc.mappedRole(['other'], mapping, 'viewer'), 'viewer')
  assert.equal(oidc.mappedRole(['vyncicd-admins'], '', 'viewer'), null, 'no mapping leaves roles to VynCICD')
  assert.ok('error' in oidc.parseRoleMapping('admins=root'))
})

test('account resolution never takes over another identity and respects linking/provisioning settings', () => {
  const identity = { sub: 'sub-1', email: 'dev@example.com', emailVerified: true, name: 'Dev', groups: [] }
  const local = { id: 'u1', email: 'dev@example.com', role: 'editor', active: true }
  const opts = { oidcAutoProvision: true, oidcLinkByEmail: false }
  assert.equal(oidc.resolveOidcAccount(identity, [local], opts).reason, 'local_account_exists')
  assert.equal(oidc.resolveOidcAccount(identity, [local], { ...opts, oidcLinkByEmail: true }).action, 'link')
  assert.equal(oidc.resolveOidcAccount({ ...identity, emailVerified: false }, [local], { ...opts, oidcLinkByEmail: true }).reason, 'email_unverified')
  assert.equal(oidc.resolveOidcAccount({ ...identity, emailVerified: null }, [local], { ...opts, oidcLinkByEmail: true }).reason, 'email_unverified',
    'linking needs an explicitly verified email')
  assert.equal(oidc.extractIdentity({ sub: 's', upn: 'a@b.io', email_verified: true }, {}, 'groups').emailVerified, null,
    'email_verified never vouches for a UPN fallback')
  const boundElsewhere = { ...local, authProvider: 'oidc', externalId: 'sub-OTHER' }
  assert.equal(oidc.resolveOidcAccount(identity, [boundElsewhere], { ...opts, oidcLinkByEmail: true }).reason, 'identity_mismatch')
  const bound = { ...local, authProvider: 'oidc', externalId: 'sub-1', email: 'renamed@example.com' }
  assert.equal(oidc.resolveOidcAccount(identity, [bound], opts).action, 'login')
  assert.equal(oidc.resolveOidcAccount(identity, [{ ...bound, active: false }], opts).reason, 'account_inactive')
  assert.equal(oidc.resolveOidcAccount(identity, [], opts).action, 'create')
  assert.equal(oidc.resolveOidcAccount(identity, [], { ...opts, oidcAutoProvision: false }).reason, 'not_provisioned')
})

test('password login stays available to admins when SSO-only mode is on', () => {
  assert.equal(oidc.passwordLoginAllowed({ oidcEnabled: true, oidcAllowPasswordLogin: false }, { role: 'editor' }), false)
  assert.equal(oidc.passwordLoginAllowed({ oidcEnabled: true, oidcAllowPasswordLogin: false }, { role: 'admin' }), true)
  assert.equal(oidc.passwordLoginAllowed({ oidcEnabled: false, oidcAllowPasswordLogin: false }, { role: 'viewer' }), true)
  const base = { oidcEnabled: true, oidcIssuerUrl: ISSUER, oidcClientId: 'c', publicUrl: 'https://ci.example.com', oidcScopes: 'openid email', oidcDefaultRole: 'viewer', oidcRoleMapping: '', oidcDisplayName: 'SSO' }
  assert.equal(oidc.oidcSettingsProblem(base), null)
  assert.match(oidc.oidcSettingsProblem({ ...base, publicUrl: '' }), /public URL/)
  assert.match(oidc.oidcSettingsProblem({ ...base, oidcScopes: 'email' }), /openid/)
  assert.match(oidc.oidcSettingsProblem({ ...base, oidcIssuerUrl: 'http://idp.example.com' }), /https/)
})

// ─── Pipeline extras ─────────────────────────────────────────────────────────

test('pipeline extras validate owner teams, triggers and notifications', () => {
  const extras = load('src/lib/pipeline-extras.ts')
  const known = () => new Set(['t-pay'])
  const ok = extras.parsePipelineExtras({
    triggerOn: ['push', 'pull_request', 'push'], ownerTeams: ['t-pay'], branches: 'main',
    notifications: { channels: ['email', 'slack'], emails: 'A@x.io, b@x.io', onSuccess: true },
  }, known)
  assert.deepEqual(ok.value.triggerOn, ['push', 'pull_request'])
  assert.deepEqual(ok.value.ownerTeams, ['t-pay'])
  assert.deepEqual(ok.value.notifications, { channels: ['email', 'slack'], emails: ['a@x.io', 'b@x.io'], onSuccess: true })
  assert.ok('error' in extras.parsePipelineExtras({ ownerTeams: ['t-unknown'] }, known))
  assert.ok('error' in extras.parsePipelineExtras({ triggerOn: ['deploy'] }, known))
  assert.ok('error' in extras.parsePipelineExtras({ notifications: { channels: ['pager'] } }, known))
  assert.ok('error' in extras.parsePipelineExtras({ notifications: { channels: ['email'], emails: ['nope'] } }, known))
  const cleared = extras.applyPipelineExtras({ id: 'p', ownerTeams: ['t-pay'], notifications: { channels: [] } },
    extras.parsePipelineExtras({ ownerTeams: [], notifications: null }, known).value)
  assert.equal('ownerTeams' in cleared, false)
  assert.equal('notifications' in cleared, false)
})

// ─── Notifications ───────────────────────────────────────────────────────────

function notifierHarness(pipeline, runs) {
  const sent = []
  const mod = load('src/lib/pipeline-notifications.ts', {
    '@/lib/data-store': { loadPipelines: () => [], loadRuns: () => [], onRunStatusChange() {} },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': { sendSlack() {}, sendTeam() {}, sendEmail() {} },
    '@/lib/commit-status': { runUrl: (s, id) => s.publicUrl ? `${s.publicUrl}/runs?runId=${id}` : undefined },
  })
  const record = channel => async (...args) => { sent.push({ channel, args }); return { status: 'accepted', code: 'ok' } }
  const notify = mod.createPipelineNotifier({
    pipelines: () => [pipeline],
    runs: () => runs,
    settings: () => ({ publicUrl: 'https://ci.example.com', alertRecipients: 'global@x.io' }),
    senders: { slack: record('slack'), teams: record('teams'), email: record('email') },
  })
  return { sent, notify, mod }
}

const nRun = (id, status, startedAt, extra = {}) => ({
  ...runBase, id, pipelineId: 'p1', branch: 'main', trigger: 'push', status, startedAt, stages: [], ...extra,
})

test('notifications: failure by default, fixed after a failure, success only when enabled, deduped per run status', async () => {
  const pipeline = { ...basePipeline, notifications: { channels: ['slack', 'email'] } }
  const previous = nRun('r0', 'failed', '2026-01-01T00:00:00Z')
  const failing = nRun('r1', 'failed', '2026-01-01T01:00:00Z', { stages: [{ name: 'test', status: 'failed', logs: ['SECRET=abc'] }] })
  const h = notifierHarness(pipeline, [previous, failing])

  const first = await h.notify(failing)
  assert.equal(first.event, 'failure')
  assert.equal(h.sent.length, 2)
  const email = h.sent.find(s => s.channel === 'email')
  assert.deepEqual(email.args[0], ['global@x.io'], 'falls back to global recipients')
  assert.match(email.args[2], /Failed stage: test/)
  assert.match(email.args[2], /https:\/\/ci\.example\.com\/runs\?runId=r1/)
  assert.doesNotMatch(email.args[2], /SECRET=abc/, 'logs are never included')
  assert.equal(await h.notify(failing), null, 'same run+status is sent once')

  const fixed = nRun('r2', 'success', '2026-01-01T02:00:00Z')
  const h2 = notifierHarness(pipeline, [previous, failing, fixed])
  assert.equal((await h2.notify(fixed)).event, 'fixed')
  const plainSuccess = nRun('r3', 'success', '2026-01-01T03:00:00Z')
  const h3 = notifierHarness(pipeline, [fixed, plainSuccess])
  assert.equal(await h3.notify(plainSuccess), null, 'success is off by default')
  const h4 = notifierHarness({ ...pipeline, notifications: { channels: ['teams'], onSuccess: true } }, [fixed, plainSuccess])
  assert.equal((await h4.notify(plainSuccess)).event, 'success')
  assert.deepEqual(h4.sent.map(s => s.channel), ['teams'])

  const h5 = notifierHarness({ ...basePipeline }, [failing])
  assert.equal(await h5.notify(failing), null, 'pipelines without notifications are left to the global alerts')
  assert.equal(await notifierHarness({ ...pipeline, notifications: { channels: ['slack'], onFailure: false } }, [failing]).notify(failing), null)
})

test('approval-required notifications email the gate approvers', async () => {
  const pipeline = { ...basePipeline, notifications: { channels: ['email'], emails: ['team@x.io'] } }
  const run = nRun('r9', 'awaiting_approval', '2026-01-01T00:00:00Z', {
    stages: [{ name: 'deploy', environment: 'prod', status: 'pending', approval: { status: 'pending', reason: 'Production deploy', approvers: ['Lead@x.io', 'dev@example.com'], requestedAt: '' } }],
  })
  const h = notifierHarness(pipeline, [run])
  const result = await h.notify(run)
  assert.equal(result.event, 'approval_required')
  assert.deepEqual(h.sent[0].args[0].sort(), ['dev@example.com', 'lead@x.io', 'team@x.io'])
  assert.match(h.sent[0].args[1], /waiting for approval/)
  assert.match(h.sent[0].args[2], /Stage: deploy → prod/)
})
