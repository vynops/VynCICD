import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))

function loadRoute(relativePath, mocks) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('@/')) {
      const target = path.join('src', name.slice(2))
      return loadRoute(`${target}${fs.existsSync(path.join(root, `${target}.tsx`)) ? '.tsx' : '.ts'}`, mocks)
    }
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

function loadPage(relativePath) {
  const iconMocks = new Proxy({}, { get: () => function IconMock() {} })
  return loadRoute(relativePath, {
    react: { Suspense() {}, useEffect() {}, useState: () => [] },
    'next/navigation': { useSearchParams: () => new URLSearchParams(), useRouter: () => ({ replace() {} }) },
    'react/jsx-runtime': { jsx() {}, jsxs() {}, Fragment: {} },
    swr() {},
    'lucide-react': iconMocks,
    '@/lib/utils': { cn() {}, timeAgo() {}, duration() {}, exportCsv() {} },
    '@/lib/fetch-json': { fetchJson() {}, fetchList() {} },
    '@/lib/settings-fields': { CONFIGURED_MASK: '***configured***' },
  })
}

test('deploymentId focuses the GET result on the requested deployment', async () => {
  const fixtures = [
    { id: 'deployment-a', environment: 'staging' },
    { id: 'deployment-b', environment: 'production' },
  ]
  const route = loadRoute('src/app/api/deployments/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
    '@/lib/data-store': { loadDeployments: () => fixtures, addDeployment() {} },
  })

  const response = await route.GET({
    nextUrl: new URL('http://localhost/api/deployments?deploymentId=deployment-b'),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), [fixtures[1]])
})

test('from filters deployment records inclusively using their ISO timestamps', async () => {
  const fixtures = [
    { id: 'older', deployedAt: '2026-10-12T00:00:00.000Z' },
    { id: 'boundary', deployedAt: '2026-11-12T09:11:04.963Z' },
    { id: 'newer', deployedAt: '2026-11-13T00:00:00.000Z' },
  ]
  const route = loadRoute('src/app/api/deployments/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
    '@/lib/data-store': { loadDeployments: () => fixtures, addDeployment() {} },
  })

  const response = await route.GET({
    nextUrl: new URL('http://localhost/api/deployments?from=2026-11-12T09%3A11%3A04.963Z'),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), fixtures.slice(1))
})

test('pipeline run links target the selected run without inferring status or time', () => {
  const { pipelineRunHref } = loadPage('src/app/(dashboard)/pipelines/page.tsx')
  const url = new URL(pipelineRunHref('pipeline-a', 'run-a'), 'http://localhost')
  assert.equal(url.searchParams.get('pipelineId'), 'pipeline-a')
  assert.equal(url.searchParams.get('runId'), 'run-a')
  assert.equal(url.searchParams.get('status'), null)
  assert.equal(url.searchParams.get('from'), null)
  assert.equal(url.searchParams.get('date'), null)
})

test('deployment run links target only the affected run', () => {
  const { deploymentRunHref } = loadPage('src/app/(dashboard)/deployments/page.tsx')
  const url = new URL(deploymentRunHref({
    runId: 'run-b',
    status: 'healthy',
    deployedAt: '2026-11-12T14:41:04.963+05:30',
  }), 'http://localhost')
  assert.equal(url.searchParams.get('runId'), 'run-b')
  assert.equal(url.searchParams.get('status'), null)
  assert.equal(url.searchParams.get('from'), null)
  assert.equal(url.searchParams.get('date'), null)
})

test('deployment dashboard requests the same retained-history limit with focused filters', () => {
  const { deploymentListApiUrl } = loadPage('src/app/(dashboard)/deployments/page.tsx')
  assert.equal(deploymentListApiUrl(null, null), '/api/deployments?limit=500')
  assert.equal(
    deploymentListApiUrl('dep-a', '2026-11-12T09:11:04.963Z'),
    '/api/deployments?limit=500&deploymentId=dep-a&from=2026-11-12T09%3A11%3A04.963Z',
  )
})

test('pipeline and deployment URL filters clear when their query scopes disappear', () => {
  const { pipelinePageFilters } = loadPage('src/app/(dashboard)/pipelines/page.tsx')
  const { deploymentPageFilters } = loadPage('src/app/(dashboard)/deployments/page.tsx')
  assert.deepEqual(pipelinePageFilters(new URLSearchParams('repoId=repo-a&pipelineId=pipe-a')), { repoId: 'repo-a', pipelineId: 'pipe-a' })
  assert.deepEqual(pipelinePageFilters(new URLSearchParams()), { repoId: null, pipelineId: null })
  assert.deepEqual(deploymentPageFilters(new URLSearchParams('deploymentId=dep-a&from=2026-11-12T00%3A00%3A00Z&environment=staging')), {
    deploymentId: 'dep-a',
    from: '2026-11-12T00:00:00Z',
    environment: 'staging',
  })
  assert.deepEqual(deploymentPageFilters(new URLSearchParams()), { deploymentId: null, from: null, environment: null })
})

test('masked secret placeholders still count as configured', () => {
  const { hasConfiguredSecret } = loadPage('src/app/(dashboard)/repositories/page.tsx')
  assert.equal(hasConfiguredSecret('***configured***'), true)
  assert.equal(hasConfiguredSecret(''), false)
})

test('manual trigger rejects disabled pipelines without creating a run', async () => {
  const route = loadRoute('src/app/api/pipelines/[id]/trigger/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
    '@/lib/data-store': {
      loadPipelines: () => [{ id: 'pipeline-a', enabled: false }],
      savePipelines() {},
      loadRepos() { throw new Error('must not load repository') },
      addRun() { throw new Error('must not create a run') },
      updateRun() { throw new Error('must not update a run') },
    },
    '@/lib/settings-store': { getSettings() { throw new Error('must not load settings') } },
    '@/lib/jenkins': { triggerJenkinsJob() { throw new Error('must not contact Jenkins') } },
    '@/lib/argocd': { syncArgoApplication() { throw new Error('must not contact Argo CD') } },
  })

  const response = await route.POST(new Request('http://localhost/api/pipelines/pipeline-a/trigger', { method: 'POST' }), {
    params: Promise.resolve({ id: 'pipeline-a' }),
  })
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'Pipeline is disabled' })
})

test('Argo triggers reject missing application references before creating a run', async () => {
  for (const argoCdApplication of [undefined, '', '   ']) {
    const route = loadRoute('src/app/api/pipelines/[id]/trigger/route.ts', {
      '@/lib/auth': { requireRole: async () => ({}) },
      '@/lib/data-store': {
        loadPipelines: () => [{ id: 'pipeline-a', enabled: true, executionMode: 'argocd', argoCdApplication }],
        addRun() { assert.fail('must not create an untrackable run') },
        savePipelines() { assert.fail('must not update the pipeline') },
      },
      '@/lib/settings-store': { getSettings() { assert.fail('must not load settings') } },
      '@/lib/jenkins': {},
      '@/lib/argocd': { syncArgoApplication() { assert.fail('must not contact Argo CD') } },
    })
    const response = await route.POST(new Request('http://localhost/api/pipelines/pipeline-a/trigger', { method: 'POST' }), {
      params: Promise.resolve({ id: 'pipeline-a' }),
    })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /Configure an Argo CD application/)
  }
})

test('incomplete Argo records report a configuration conflict without changing history', async () => {
  for (const argoCdApplication of [undefined, '', '   ']) {
    const run = { id: 'run-a', executionMode: 'argocd', status: 'pending', argoCdApplication }
    const route = loadRoute('src/app/api/runs/[id]/argocd/route.ts', {
      '@/lib/auth': { requireRole: async () => ({}) },
      '@/lib/data-store': {
        loadRuns: () => [run],
        updateRun() { assert.fail('must not infer a historical run status') },
        savePipelines() { assert.fail('must not change pipeline history') },
      },
      '@/lib/argocd': { getArgoApplication() { assert.fail('must not query an unknown application') } },
    })
    const response = await route.GET(new Request('http://localhost/api/runs/run-a/argocd'), {
      params: Promise.resolve({ id: 'run-a' }),
    })
    assert.equal(response.status, 409)
    assert.match((await response.json()).error, /no saved Argo CD application reference/)
    assert.equal(run.status, 'pending')
  }
})

test('successful Argo CD polls record one deployment per run', async () => {
  const run = { id: 'run-a', pipelineId: 'pipe-a', pipelineName: 'argo', repoFullName: 'team/repo', commit: 'abcdef123', author: 'dev', executionMode: 'argocd', status: 'running', argoCdApplication: 'app-a', startedAt: new Date(Date.now() - 60000).toISOString() }
  const deployments = []
  const route = loadRoute('src/app/api/runs/[id]/argocd/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
    '@/lib/audit-store': { recordAuditBestEffort() {} },
    '@/lib/data-store': {
      loadRuns: () => [run],
      updateRun: (_id, patch) => Object.assign(run, patch),
      loadPipelines: () => [{ id: 'pipe-a', environments: [] }],
      savePipelines() {},
      loadDeployments: () => deployments,
      addDeployment: data => { deployments.unshift(data); return { ...data, id: 'dep-1' } },
    },
    '@/lib/argocd': { getArgoApplication: async () => ({ spec: { destination: { namespace: 'staging' } }, status: { sync: { status: 'Synced' }, health: { status: 'Healthy' } } }) },
  })
  for (let i = 0; i < 2; i++) {
    const response = await route.GET(new Request('http://localhost/api/runs/run-a/argocd'), { params: Promise.resolve({ id: 'run-a' }) })
    assert.equal(response.status, 200)
  }
  assert.equal(deployments.length, 1)
  assert.equal(deployments[0].environment, 'staging')
  assert.equal(deployments[0].k8sNamespace, 'staging')
  assert.equal(deployments[0].version, 'abcdef1')
  assert.ok(run.durationMs >= 60000 && run.durationMs < 70000)
})

test('successful Jenkins runs without a target environment are not deployments', async () => {
  const run = { id: 'run-j', pipelineId: 'pipe-j', status: 'running', executionMode: 'jenkinsfile', jenkinsBuildUrl: 'http://jenkins/job/x/1/', startedAt: new Date().toISOString() }
  let added = 0
  const route = loadRoute('src/app/api/runs/[id]/jenkins/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
    '@/lib/audit-store': { recordAuditBestEffort() {} },
    '@/lib/data-store': {
      loadRuns: () => [run],
      updateRun: (_id, patch) => Object.assign(run, patch),
      loadPipelines: () => [{ id: 'pipe-j', environments: [] }],
      savePipelines() {},
      loadDeployments: () => [],
      addDeployment() { added++ },
    },
    '@/lib/jenkins': { getJenkinsBuild: async () => ({ building: false, result: 'SUCCESS', number: 1, url: run.jenkinsBuildUrl }), getJenkinsConsole: async () => '', getJenkinsQueue() {} },
  })
  const response = await route.GET(new Request('http://localhost/api/runs/run-j/jenkins'), { params: Promise.resolve({ id: 'run-j' }) })
  assert.equal(response.status, 200)
  assert.equal(run.status, 'success')
  assert.equal(added, 0)
})

test('Jenkins build and console requests use the configured Jenkins origin', async () => {
  const jenkins = loadRoute('src/lib/jenkins.ts', {
    '@/lib/settings-store': { getSettings: () => ({ jenkinsUrl: 'http://127.0.0.1:8080/', jenkinsUsername: 'u', jenkinsApiToken: 't' }) },
  })
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => {
    calls.push(String(url))
    return new Response(String(url).endsWith('/consoleText') ? 'log' : '{"building":false,"result":"SUCCESS"}', { status: 200 })
  }
  try {
    await jenkins.getJenkinsBuild('http://203.0.113.10:8080/job/demo/6/')
    await jenkins.getJenkinsConsole('http://203.0.113.10:8080/job/demo/6/')
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(calls, ['http://127.0.0.1:8080/job/demo/6/api/json', 'http://127.0.0.1:8080/job/demo/6/consoleText'])
})

test('external trigger failure returns a failed run instead of a success response', async () => {
  const pipeline = {
    id: 'pipeline-a',
    name: 'synthetic pipeline',
    repoId: 'repo-a',
    repoFullName: 'team/repo',
    enabled: true,
    executionMode: 'jenkinsfile',
    jenkinsJob: 'synthetic-job',
    branch: 'main',
    stages: [],
  }
  const run = { id: 'run-failed', status: 'pending' }
  const route = loadRoute('src/app/api/pipelines/[id]/trigger/route.ts', {
    '@/lib/auth': { requireRole: async () => ({ name: 'Test User', email: 'test@example.invalid' }) },
    '@/lib/data-store': {
      loadPipelines: () => [pipeline],
      savePipelines() {},
      loadRepos: () => [{ id: 'repo-a', fullName: 'team/repo' }],
      addRun: input => Object.assign(run, input),
      updateRun: (_id, patch) => Object.assign(run, patch),
    },
    '@/lib/settings-store': { getSettings: () => ({ defaultTimeoutMinutes: 5, defaultRetryCount: 0 }) },
    '@/lib/jenkins': { triggerJenkinsJob: async () => { throw new Error('Synthetic trigger failure') } },
    '@/lib/argocd': { syncArgoApplication() { throw new Error('must not sync Argo CD') } },
  })

  const response = await route.POST(new Request('http://localhost/api/pipelines/pipeline-a/trigger', { method: 'POST' }), {
    params: Promise.resolve({ id: 'pipeline-a' }),
  })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { ok: false, runId: 'run-failed', error: 'Synthetic trigger failure' })
})

function webhookMocks(pipelines, calls) {
  const runs = []
  return {
    '@/lib/audit-store': { recordAuditBestEffort: (...event) => calls.audit.push(event[3]) },
    '@/lib/data-store': {
      loadPipelines: () => pipelines,
      savePipelines() {},
      loadRepos: () => [{ id: 'repo-a', fullName: 'team/repo', cloneUrl: 'http://git.invalid/team/repo.git' }],
      saveRepos() {},
      addRun: input => { const run = { id: `run-${runs.length + 1}`, ...input }; runs.push(run); return run },
      updateRun: (id, patch) => Object.assign(runs.find(r => r.id === id), patch),
    },
    '@/lib/settings-store': { getSettings: () => ({ defaultTimeoutMinutes: 5, defaultRetryCount: 0, argoCdUrl: 'https://argo.invalid', giteaWebhookSecret: 'saved-secret' }) },
    '@/lib/jenkins': { triggerJenkinsJob: async (job, params) => { calls.jenkins.push([job, params]); return { queueUrl: 'https://jenkins.invalid/queue/1' } } },
    '@/lib/argocd': { syncArgoApplication: async (app, project) => { calls.argo.push([app, project]) } },
    runs,
  }
}

test('push webhooks dispatch Jenkinsfile and Argo CD pipelines to their engines', async () => {
  const base = { enabled: true, triggerOn: ['push'], repoId: 'repo-a', branch: 'main', stages: [] }
  const pipelines = [
    { ...base, id: 'native', name: 'native' },
    { ...base, id: 'jenkins', name: 'jenkins', executionMode: 'jenkinsfile', jenkinsJob: 'job-a', jenkinsParameters: { A: '1' } },
    { ...base, id: 'argo', name: 'argo', executionMode: 'argocd', argoCdApplication: 'app-a', argoCdProject: 'proj-a' },
    { ...base, id: 'argo-missing', name: 'argo-missing', executionMode: 'argocd', argoCdApplication: ' ' },
  ]
  const calls = { jenkins: [], argo: [], audit: [] }
  const mocks = webhookMocks(pipelines, calls)
  const { processWebhookPush } = loadRoute('src/lib/webhook-utils.ts', mocks)

  const created = await processWebhookPush({ fullName: 'team/repo', branch: 'main', commit: 'abcdef123456', commitMessage: 'msg', author: 'a', authorEmail: 'a@example.invalid', provider: 'gitea' })

  assert.deepEqual(created, ['run-1', 'run-2', 'run-3'])
  assert.deepEqual(mocks.runs.map(r => [r.executionMode, r.status]), [['native', 'pending'], ['jenkinsfile', 'pending'], ['argocd', 'running']])
  assert.equal(mocks.runs[1].jenkinsQueueUrl, 'https://jenkins.invalid/queue/1')
  assert.equal(mocks.runs[2].argoCdApplication, 'app-a')
  assert.deepEqual(calls.jenkins, [['job-a', { A: '1' }]])
  assert.deepEqual(calls.argo, [['app-a', 'proj-a']])
  assert.ok(calls.audit.some(detail => detail === 'pipeline=argo-missing;reason=argocd_application_missing'))
  assert.equal(pipelines[2].lastRunStatus, 'running')
})

test('Gitea webhook verifies signatures with the secret saved in settings', async () => {
  const calls = { jenkins: [], argo: [], audit: [] }
  const mocks = webhookMocks([], calls)
  const route = loadRoute('src/app/api/webhooks/gitea/route.ts', mocks)
  const body = JSON.stringify({ ref: 'refs/heads/main', after: 'abcdef123456', repository: { full_name: 'team/repo' }, head_commit: { message: 'm' }, pusher: { login: 'a' } })
  const crypto = require('node:crypto')
  const sign = secret => crypto.createHmac('sha256', secret).update(body).digest('hex')
  const post = signature => route.POST(new Request('http://localhost/api/webhooks/gitea', {
    method: 'POST', body, headers: { 'x-gitea-signature': signature, 'x-gitea-event': 'push' },
  }))

  assert.equal((await post(sign('wrong-secret'))).status, 401)
  assert.notEqual((await post(sign('saved-secret'))).status, 401)
})

test('rollback endpoint reports unsupported execution without claiming success', async () => {
  const route = loadRoute('src/app/api/deployments/[id]/rollback/route.ts', {
    '@/lib/auth': { requireRole: async () => ({}) },
  })

  const response = await route.POST(new Request('http://localhost/api/deployments/deployment-a/rollback', { method: 'POST' }))
  assert.equal(response.status, 501)
  assert.deepEqual(await response.json(), {
    error: 'Rollback execution is not configured; no rollback was performed.',
  })
})

test('release check compares the installed commit with the latest GitHub release', async t => {
  const installed = 'a'.repeat(40)
  const latest = { tag_name: 'v1.2.0', name: 'v1.2.0', published_at: '2026-12-01T00:00:00Z', html_url: 'https://github.com/vynops/VynCICD/releases/tag/v1.2.0', draft: false, prerelease: false }
  let comparison
  const requested = []
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(String(url))
    if (String(url).endsWith('/releases/latest')) return Response.json(latest)
    return comparison ? Response.json(comparison) : new Response('{}', { status: 404 })
  })
  const { checkLatestRelease } = loadRoute('src/lib/release-check.ts', {})

  comparison = { status: 'ahead', ahead_by: 3, files: [{ filename: 'src/a.ts' }] }
  assert.deepEqual(await checkLatestRelease(installed), {
    status: 'available', commitsBehind: 3, files: ['src/a.ts'],
    release: { tag: 'v1.2.0', name: 'v1.2.0', publishedAt: '2026-12-01T00:00:00Z', url: latest.html_url },
  })
  assert.equal(requested[1], `https://api.github.com/repos/vynops/VynCICD/compare/${installed}...v1.2.0?per_page=100`)
  comparison = { status: 'identical' }
  assert.equal((await checkLatestRelease(installed)).status, 'current')
  comparison = { status: 'behind', behind_by: 1 }
  assert.deepEqual(await checkLatestRelease(installed).then(r => [r.status, r.commitsAhead]), ['newer', 1])
  comparison = undefined
  assert.match((await checkLatestRelease(installed)).message, /not in the published GitHub history/)
  const unknown = await checkLatestRelease(null)
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.release.tag, 'v1.2.0')
})

test('runner clones from saved Gitea settings before env fallback and masks the token', async () => {
  const { giteaCloneSource } = await import('../src/agent/gitea-source.mjs')
  const env = { GITEA_URL: 'http://env-gitea:3000', GITEA_TOKEN: 'env-token' }
  const saved = giteaCloneSource({ giteaUrl: 'http://127.0.0.1:3300/', giteaToken: 'saved-token' }, env, 'owner/repo')
  assert.equal(saved.url, 'http://oauth2:saved-token@127.0.0.1:3300/owner/repo.git')
  assert.equal(saved.redact(`fatal: unable to access '${saved.url}'`), "fatal: unable to access 'http://oauth2:***@127.0.0.1:3300/owner/repo.git'")
  assert.equal(giteaCloneSource({ giteaUrl: '', giteaToken: '' }, env, 'owner/repo').url, 'http://oauth2:env-token@env-gitea:3000/owner/repo.git')
  assert.equal(giteaCloneSource(null, {}, 'owner/repo').url, 'http://localhost:10080/owner/repo.git')
})
