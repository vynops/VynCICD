import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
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

function inTempCwd(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-secrets-'))
  const cwd = process.cwd()
  const envKey = process.env.VYNCICD_ENCRYPTION_KEY
  delete process.env.VYNCICD_ENCRYPTION_KEY
  process.chdir(dir)
  try { return fn(dir) } finally {
    process.chdir(cwd)
    if (envKey === undefined) delete process.env.VYNCICD_ENCRYPTION_KEY
    else process.env.VYNCICD_ENCRYPTION_KEY = envKey
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('secrets are encrypted at rest and only released to the matching run scopes', () => inTempCwd(dir => {
  const store = load('src/lib/vault-store.ts', { '@/lib/data-store': {} })
  store.upsertSecret({ scope: 'pipeline', scopeId: 'p1', name: 'API_TOKEN', value: 'super-secret-value' }, 'admin')
  store.upsertSecret({ scope: 'environment', scopeId: 'prod', name: 'DB_PASS', value: 'prod-pass-123' }, 'admin')
  store.upsertSecret({ scope: 'environment', scopeId: 'staging', name: 'DB_PASS', value: 'staging-pass' }, 'admin')
  store.upsertSecret({ scope: 'pipeline', scopeId: 'other', name: 'API_TOKEN', value: 'other-pipeline' }, 'admin')

  const raw = fs.readFileSync(path.join(dir, 'data', 'secrets.json'), 'utf8')
  assert.doesNotMatch(raw, /super-secret-value|prod-pass-123/)
  assert.equal(store.listSecrets().some(s => 'ciphertext' in s || 'value' in s), false)

  const secrets = store.secretsForRun({ pipelineId: 'p1', stages: [{ name: 'deploy', type: 'deploy', environment: 'prod' }] })
  assert.deepEqual(secrets, { pipeline: { API_TOKEN: 'super-secret-value' }, environments: { prod: { DB_PASS: 'prod-pass-123' } } })

  // Tampering with the scope binding (AAD) or the key must fail decryption.
  const stored = JSON.parse(raw)
  stored.find(s => s.scopeId === 'staging').scopeId = 'prod-copy'
  stored.find(s => s.scopeId === 'prod-copy').scopeId = 'prod'
  fs.writeFileSync(path.join(dir, 'data', 'secrets.json'), JSON.stringify(stored))
  assert.throws(() => store.secretsForRun({ pipelineId: 'none', stages: [{ type: 'deploy', environment: 'prod' }] }))
}))

test('a different encryption key cannot decrypt stored secrets', () => inTempCwd(() => {
  const store = load('src/lib/vault-store.ts', { '@/lib/data-store': {} })
  store.upsertSecret({ scope: 'pipeline', scopeId: 'p1', name: 'TOKEN', value: 'value-1234' }, 'admin')
  process.env.VYNCICD_ENCRYPTION_KEY = 'a-completely-different-key'
  assert.throws(() => store.secretsForRun({ pipelineId: 'p1', stages: [] }))
}))

test('secret input validation rejects bad and reserved names', () => {
  const store = load('src/lib/vault-store.ts', { '@/lib/data-store': {} })
  const base = { scope: 'pipeline', scopeId: 'p1', value: 'x' }
  assert.ok('value' in store.validateSecretInput({ ...base, name: 'GOOD_NAME_1' }))
  for (const name of ['lower', '1START', 'PATH', 'KUBECONFIG', 'BAD-NAME', '']) {
    assert.ok('error' in store.validateSecretInput({ ...base, name }), name)
  }
  assert.ok('error' in store.validateSecretInput({ ...base, name: 'BIG', value: 'x'.repeat(33 * 1024) }))
  assert.ok('error' in store.validateSecretInput({ ...base, scope: 'global', name: 'OK' }))
})

test('masking hides whole values and each line of multi-line values', () => {
  const { maskSecrets } = load('src/lib/vault-store.ts', { '@/lib/data-store': {} })
  const pem = '-----BEGIN KEY-----\nAAAABBBBCCCC\n-----END KEY-----'
  assert.deepEqual(
    maskSecrets(['token=hunter2-long ok', 'AAAABBBBCCCC', 'abc stays'], ['hunter2-long', pem, 'abc']),
    ['token=*** ok', '***', 'abc stays'],
  )
})

test('runner vault endpoint only serves a stage that is executing', async () => {
  const runs = [
    { id: 'r1', pipelineId: 'p1', status: 'pending', stages: [{ name: 'build', type: 'build', status: 'pending' }] },
    { id: 'r2', pipelineId: 'p1', status: 'running', stages: [{ name: 'build', type: 'build', status: 'running' }] },
  ]
  const route = load('src/app/api/runner/vault/route.ts', {
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/data-store': { loadRuns: () => runs, loadEnvironments: () => [] },
    '@/lib/vault-store': { secretsForRun: () => ({ pipeline: { A: 'b' }, environments: {} }) },
  })
  const req = (id, token = 'runner', stage = 'build') => ({ headers: new Headers({ 'x-runner-token': token }), nextUrl: new URL(`http://x/api/runner/vault?runId=${id}&stage=${stage}`) })
  assert.equal((await route.GET(req('r2', 'wrong'))).status, 401)
  assert.equal((await route.GET(req('r1'))).status, 409)
  assert.equal((await route.GET(req('r2', 'runner', 'missing'))).status, 404)
  const ok = await route.GET(req('r2'))
  assert.equal(ok.status, 200)
  assert.deepEqual((await ok.json()).variables, { A: 'b' })
})

test('cron parsing supports steps, ranges, lists, macros and day-of-month/day-of-week OR', () => {
  const { parseCron, cronMatches, validateCron } = load('src/lib/cron.ts')
  const at = iso => new Date(iso)
  assert.equal(cronMatches(parseCron('*/15 9-17 * * 1-5'), at('2026-01-05T09:30:00Z')), true)   // Monday
  assert.equal(cronMatches(parseCron('*/15 9-17 * * 1-5'), at('2026-01-05T09:31:00Z')), false)
  assert.equal(cronMatches(parseCron('*/15 9-17 * * 1-5'), at('2026-01-04T09:30:00Z')), false)  // Sunday
  assert.equal(cronMatches(parseCron('0 0 * * 7'), at('2026-01-04T00:00:00Z')), true)           // 7 = Sunday
  assert.equal(cronMatches(parseCron('@daily'), at('2026-03-01T00:00:00Z')), true)
  assert.equal(cronMatches(parseCron('0 12 1,15 * *'), at('2026-03-15T12:00:00Z')), true)
  // Both day fields restricted: either may match (Vixie cron semantics).
  assert.equal(cronMatches(parseCron('0 0 13 * 5'), at('2026-02-13T00:00:00Z')), true)
  assert.equal(cronMatches(parseCron('0 0 13 * 5'), at('2026-02-20T00:00:00Z')), true)
  assert.equal(cronMatches(parseCron('0 0 13 * 5'), at('2026-02-19T00:00:00Z')), false)
  // Timezone-aware: 02:30 UTC is 08:00 in Asia/Kolkata.
  assert.equal(cronMatches(parseCron('0 8 * * *'), at('2026-01-05T02:30:00Z'), 'Asia/Kolkata'), true)
  for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '*/0 * * * *', '5-1 * * * *', 'a b c d e']) {
    assert.notEqual(validateCron(bad), null, bad)
  }
})

test('scheduler fires a due pipeline once per minute and skips disabled or unscheduled pipelines', () => {
  const { scheduledPipelinesDue } = load('src/lib/scheduler.ts', {
    '@/lib/data-store': {}, '@/lib/settings-store': {}, '@/lib/clusters': {}, '@/lib/pipeline-dispatch': {}, '@/lib/audit-store': {},
  })
  const now = new Date('2026-01-05T10:00:20Z')
  const pipelines = [
    { id: 'a', enabled: true, schedule: '0 10 * * *' },
    { id: 'b', enabled: false, schedule: '0 10 * * *' },
    { id: 'c', enabled: true, schedule: '' },
    { id: 'd', enabled: true, schedule: '5 10 * * *' },
    { id: 'e', enabled: true, schedule: 'not cron' },
  ]
  assert.deepEqual(scheduledPipelinesDue(pipelines, now, 'UTC', {}).map(p => p.id), ['a'])
  assert.deepEqual(scheduledPipelinesDue(pipelines, now, 'UTC', { a: '2026-01-05T10:00' }).map(p => p.id), [])
})

test('commit status maps run states to each Git provider and skips runs without a commit SHA', async () => {
  const { buildStatusRequest, publishCommitStatus } = load('src/lib/commit-status.ts')
  const sha = 'a'.repeat(40)
  const settings = {
    commitStatusEnabled: true, publicUrl: 'https://ci.example.com/', githubToken: 'gh', gitlabToken: 'gl', gitlabUrl: '',
    bitbucketUsername: 'u', bitbucketAppPassword: 'p', giteaUrl: 'https://git.example.com', giteaToken: 'gt',
  }
  const run = (over = {}) => ({ id: 'r1', pipelineName: 'Build', repoFullName: 'org/app', provider: 'github', commitSha: sha, status: 'failed', ...over })

  const gh = buildStatusRequest(run(), settings)
  assert.equal(gh.url, `https://api.github.com/repos/org/app/statuses/${sha}`)
  assert.equal(gh.init.headers.Authorization, 'Bearer gh')
  assert.deepEqual(JSON.parse(gh.init.body), { state: 'failure', description: 'Build: Pipeline failed', context: 'vyncicd/Build', target_url: 'https://ci.example.com/runs?runId=r1' })
  assert.equal(JSON.parse(buildStatusRequest(run({ status: 'running' }), settings).init.body).state, 'pending')

  const gl = buildStatusRequest(run({ provider: 'gitlab', repoFullName: 'group/sub/app', status: 'cancelled' }), settings)
  assert.match(gl.url, new RegExp(`^https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp/statuses/${sha}\\?`))
  assert.equal(new URL(gl.url).searchParams.get('state'), 'canceled')

  const bb = buildStatusRequest(run({ provider: 'bitbucket', status: 'success' }), settings)
  assert.equal(JSON.parse(bb.init.body).state, 'SUCCESSFUL')
  assert.equal(buildStatusRequest(run({ provider: 'bitbucket' }), { ...settings, publicUrl: '' }), null)

  const gitea = buildStatusRequest(run({ provider: 'gitea', status: 'awaiting_approval' }), settings)
  assert.equal(gitea.url, `https://git.example.com/api/v1/repos/org/app/statuses/${sha}`)
  assert.equal(JSON.parse(gitea.init.body).description, 'Build: Waiting for deployment approval')

  assert.equal(buildStatusRequest(run({ commitSha: undefined }), settings), null)
  assert.equal(buildStatusRequest(run(), { ...settings, githubToken: '' }), null)

  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201 } }
  assert.equal(await publishCommitStatus(run({ id: 'p1' }), settings, fetchImpl), 'sent')
  assert.equal(await publishCommitStatus(run({ id: 'p1' }), settings, fetchImpl), 'skipped')
  assert.equal(await publishCommitStatus(run({ id: 'p2' }), { ...settings, commitStatusEnabled: false }, fetchImpl), 'skipped')
  assert.equal(await publishCommitStatus(run({ id: 'p3' }), settings, async () => { throw new Error('down') }), 'failed')
  assert.equal(calls.length, 1)
})

test('external run poller completes active Argo CD and Jenkins runs and tolerates per-run failures', async () => {
  let runs = [
    { id: 'a1', pipelineId: 'p1', status: 'running', executionMode: 'argocd', argoCdApplication: 'app1', startedAt: '2026-01-01T00:00:00Z' },
    { id: 'a2', pipelineId: 'p2', status: 'running', executionMode: 'argocd', argoCdApplication: 'broken' },
    { id: 'j1', pipelineId: 'p3', status: 'running', executionMode: 'jenkinsfile', jenkinsBuildUrl: 'http://j/1/' },
    { id: 'n1', pipelineId: 'p4', status: 'running', executionMode: 'native' },
    { id: 'a3', pipelineId: 'p5', status: 'success', executionMode: 'argocd', argoCdApplication: 'app1' },
  ]
  let pipelines = ['p1', 'p2', 'p3'].map((id, i) => ({ id, lastRunId: ['a1', 'a2', 'j1'][i], lastRunStatus: 'running' }))
  const polled = []
  const { refreshActiveExternalRuns } = load('src/lib/external-run-refresh.ts', {
    '@/lib/argocd': { getArgoApplication: async name => {
      polled.push(name)
      if (name === 'broken') throw new Error('argo unreachable')
      return { status: { sync: { status: 'Synced' }, health: { status: 'Healthy' } }, spec: { destination: { namespace: 'dev' } } }
    } },
    '@/lib/jenkins': { getJenkinsQueue: async () => ({}), getJenkinsBuild: async url => ({ building: false, result: 'FAILURE', number: 1, url }) },
    '@/lib/data-store': {
      loadRuns: () => runs,
      updateRun: (id, patch) => { runs = runs.map(r => r.id === id ? { ...r, ...patch } : r); return runs.find(r => r.id === id) },
      loadPipelines: () => pipelines,
      savePipelines: next => { pipelines = next },
    },
    '@/lib/external-deployment': { recordExternalDeployment: () => null },
    '@/lib/audit-store': { recordAuditBestEffort: () => {} },
  })
  const warn = console.warn
  console.warn = () => {}
  try { assert.equal(await refreshActiveExternalRuns(), 3) } finally { console.warn = warn }
  assert.deepEqual(polled.sort(), ['app1', 'broken'])
  const byId = Object.fromEntries(runs.map(r => [r.id, r]))
  assert.equal(byId.a1.status, 'success')
  assert.ok(byId.a1.finishedAt)
  assert.equal(byId.a2.status, 'running')
  assert.equal(byId.j1.status, 'failed')
  assert.equal(byId.n1.status, 'running')
  assert.deepEqual(pipelines.map(p => p.lastRunStatus), ['success', 'running', 'failed'])
})
