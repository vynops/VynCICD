import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const { NextRequest, NextResponse } = require('next/server')
const root = fileURLToPath(new URL('..', import.meta.url))

function loader(mocks = {}) {
  const cache = new Map()
  function load(relative) {
    const filename = path.resolve(root, relative)
    if (cache.has(filename)) return cache.get(filename).exports
    const compiled = new Module(filename)
    compiled.filename = filename
    compiled.paths = Module._nodeModulePaths(path.dirname(filename))
    compiled.require = name => {
      if (name in mocks) return mocks[name]
      if (name.startsWith('@/')) {
        const relative = path.join('src', name.slice(2))
        return load(`${relative}${fs.existsSync(path.join(root, `${relative}.tsx`)) ? '.tsx' : '.ts'}`)
      }
      return require(name)
    }
    cache.set(filename, compiled)
    compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
        esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }, fileName: filename,
    }).outputText, filename)
    return compiled.exports
  }
  return load
}

function fixture() {
  const now = new Date().toISOString()
  const state = {
    role: 'admin', recordedUsage: [], auditWrites: [], deployments: [], runs: [
      { id: 'old', pipelineId: 'p-2', pipelineName: 'Same name', status: 'failed', startedAt: '2020-01-01T00:00:00Z' },
      { id: 'failed-1', pipelineId: 'p-1', pipelineName: 'Same name', status: 'failed', startedAt: now },
      { id: 'success', pipelineId: 'p-2', pipelineName: 'Same name', status: 'success', durationMs: 3600000, startedAt: now },
      { id: 'failed-2', pipelineId: 'p-2', pipelineName: 'Same name', status: 'failed', startedAt: now },
      { id: 'pending', pipelineId: 'p-2', pipelineName: 'Same name', status: 'pending', startedAt: now },
    ], settings: { ...Object.fromEntries(loader()(path.join('src', 'lib', 'settings-fields.ts')).SECRET_SETTING_FIELDS.map(key => [key, ''])),
      aiApiKey: 'SYNTHETIC_AI_VALUE', groqApiKey: 'SYNTHETIC_GROQ_VALUE',
      smtpPassword: 'SYNTHETIC_SMTP_VALUE', argoCdToken: 'SYNTHETIC_ARGO_VALUE',
      deploymentFrequencyTarget: 5, leadTimeTargetHours: 24, mttrTargetMinutes: 60, changeFailureRateTarget: 5 },
  }
  const load = loader({
    '@/lib/audit-store': {
      recordAudit: (...event) => state.auditWrites.push(event.slice(0, 4)),
      recordAuditBestEffort: (...event) => state.auditWrites.push(event.slice(0, 4)),
    },
    '@/lib/auth': { requireRole: async (_req, role) => role === 'admin' && state.role !== 'admin'
      ? NextResponse.json({ error: 'Forbidden' }, { status: 403 }) : { id: 'synthetic-admin', role: state.role } },
    '@/lib/data-store': {
      loadRuns: () => state.runs, loadDeployments: () => state.deployments, loadScans: () => [],
      loadEnvironments: () => state.environments ?? [],
      addDeployment: value => {
        const deployment = { ...value, id: `deployment-${state.deployments.length + 1}` }
        state.deployments.push(deployment)
        return deployment
      },
    },
    '@/lib/copilot-usage': { recordUsage: (...args) => state.recordedUsage.push(args) },
    '@/lib/oncall-store': { loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({ ...state.settings }),
      saveSettings: patch => (state.settings = { ...state.settings, ...patch }) },
  })
  return { state, load }
}

test('deployment records are audited with identifiers and status only', async () => {
  const { state, load } = fixture()
  const { POST } = load(path.join('src', 'app', 'api', 'deployments', 'route.ts'))
  const response = await POST(new NextRequest('http://localhost:3050/api/deployments', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'run-1', pipelineName: 'Synthetic', environment: 'staging', status: 'healthy' }),
  }))
  assert.equal(response.status, 201)
  assert.deepEqual(state.auditWrites[0], [
    'synthetic-admin', 'deployment.record', 'succeeded',
    'deployment=deployment-1;run=run-1;environment=staging;status=healthy',
  ])
})

test('run source filters apply before the result limit and reject invalid filters', async () => {
  const { state, load } = fixture()
  const { GET } = load(path.join('src', 'app', 'api', 'runs', 'route.ts'))
  const response = await GET(new NextRequest('http://localhost:3050/api/runs?limit=1&pipelineId=p-2&status=failed&from=2025-01-01T00:00:00Z'))
  assert.deepEqual((await response.json()).map(run => run.id), ['failed-2'])
  const completed = await (await GET(new NextRequest('http://localhost:3050/api/runs?status=completed&from=2025-01-01T00:00:00Z'))).json()
  assert.deepEqual(completed.map(run => run.id), ['failed-1', 'success', 'failed-2'])
  for (const query of ['limit=0', 'limit=1.5', 'status=unknown', 'from=invalid', 'date=2026-02-31']) {
    assert.equal((await GET(new NextRequest(`http://localhost:3050/api/runs?${query}`))).status, 400)
  }
  state.runs = [{ ...state.runs[1], id: 'offset', startedAt: '2026-01-02T00:30:00+02:00' }]
  const utcDay = await (await GET(new NextRequest('http://localhost:3050/api/runs?date=2026-01-01'))).json()
  assert.deepEqual(utcDay.map(run => run.id), ['offset'])
})

test('analytics drilldowns retain pipeline identity and exclude unfinished runs from failure rates', async () => {
  const { state, load } = fixture()
  const request = new NextRequest('http://localhost:3050/api/analytics')
  const { GET } = load(path.join('src', 'app', 'api', 'analytics', 'route.ts'))
  const data = await (await GET(request)).json()
  assert.equal(data.changeFailureRate, 66.7)
  assert.equal(data.sampleCounts.completedRuns, 3)
  assert.equal(data.leadTimeHours, 1)
  assert.deepEqual(data.topFailingPipelines.map(row => [row.pipelineId, row.failRate]), [['p-1', 100], ['p-2', 50]])
  const summary = load(path.join('src', 'app', 'api', 'analytics', 'summary', 'route.ts'))
  assert.equal((await (await summary.GET(request)).json()).changeFailureRate, data.changeFailureRate)
  state.runs = []
  const empty = await (await GET(request)).json()
  assert.equal(empty.sampleCounts.successfulRuns, 0)
  assert.equal(empty.sampleCounts.completedRuns, 0)
  assert.equal(empty.mttrMinutes, null)
})

test('deployment DORA uses production deployments, promotion origin lead time, rollbacks and restore time', () => {
  const { computeDeploymentDora } = loader()(path.join('src', 'lib', 'dora.ts'))
  const now = Date.parse('2026-03-31T00:00:00Z')
  const at = h => new Date(Date.parse('2026-03-20T00:00:00Z') + h * 3600000).toISOString()
  const runs = [{ id: 'r1', startedAt: at(0) }, { id: 'r2', startedAt: at(10) }, { id: 'r3', startedAt: at(20) }]
  const environments = [{ name: 'staging', type: 'staging' }, { name: 'prod', type: 'production' }]
  const deployments = [
    { id: 'd-stg', runId: 'r1', environment: 'staging', status: 'healthy', deployedAt: at(1), finishedAt: at(1) },
    { id: 'd1', runId: 'r-promo', environment: 'prod', status: 'healthy', deployedAt: at(4), finishedAt: at(4), promotedFrom: 'd-stg', origin: 'promotion' },
    { id: 'd2', runId: 'r2', environment: 'prod', status: 'failed', deployedAt: at(12), finishedAt: at(12) },
    { id: 'd3', runId: 'rb', environment: 'prod', status: 'healthy', deployedAt: at(12.5), finishedAt: at(13), origin: 'rollback' },
    { id: 'd4', runId: 'r3', environment: 'prod', status: 'healthy', deployedAt: at(22), finishedAt: at(22) },
    { id: 'old', runId: 'r1', environment: 'prod', status: 'failed', deployedAt: '2025-01-01T00:00:00Z' },
  ]
  const dora = computeDeploymentDora({ deployments, runs, environments, now })
  assert.equal(dora.scope, 'production')
  assert.equal(dora.deployments, 3)
  assert.equal(dora.frequencyPerWeek, 0.7)
  assert.equal(dora.leadTimeHours, 3)
  assert.equal(dora.changeFailureRate, 33.3)
  assert.equal(dora.restoreMinutes, 60)
  const none = computeDeploymentDora({ deployments: [], runs: [], environments: [], now })
  assert.deepEqual([none.scope, none.leadTimeHours, none.changeFailureRate, none.restoreMinutes], ['all', null, null, null])
})

test('settings save round-trips preserve configured credentials and never return their values', async () => {
  const { state, load } = fixture()
  const { GET, POST } = load(path.join('src', 'app', 'api', 'settings', 'route.ts'))
  const request = new NextRequest('http://localhost:3050/api/settings')
  const original = { ...state.settings }
  const masked = await (await GET(request)).json()
  for (const key of ['aiApiKey', 'groqApiKey', 'smtpPassword', 'argoCdToken']) assert.equal(masked[key], '***configured***')
  const response = await POST(new NextRequest(request.url, { method: 'POST', body: JSON.stringify({ ...masked, deploymentFrequencyTarget: 9 }) }))
  assert.equal(response.status, 200)
  const saved = await response.json()
  assert.equal(saved.deploymentFrequencyTarget, 9)
  for (const key of ['aiApiKey', 'groqApiKey', 'smtpPassword', 'argoCdToken']) {
    assert.equal(state.settings[key], original[key])
    assert.equal(saved[key], '***configured***')
  }
  assert.equal(JSON.stringify(saved).includes('SYNTHETIC_'), false)
  assert.deepEqual(state.auditWrites.filter(([actor, action]) => action === 'settings.save').map(([, , result]) => result),
    ['requested', 'succeeded'])
  assert.equal(JSON.stringify(state.auditWrites).includes('SYNTHETIC_'), false)
  for (const body of [[], { deploymentFrequencyTarget: 'invalid' }, { deploymentFrequencyTarget: 0 }, { unknown: true }]) {
    assert.equal((await POST(new NextRequest(request.url, { method: 'POST', body: JSON.stringify(body) }))).status, 400)
  }
  state.role = 'viewer'
  assert.equal((await POST(new NextRequest(request.url, { method: 'POST', body: '{}' }))).status, 403)
})

test('Groq draft tests, saved-key retests and Copilot use the same replacement key with legacy fallback', async () => {
  const { state, load } = fixture()
  state.runs = []
  state.settings.aiProvider = 'groq'
  state.settings.aiModel = 'openai/gpt-oss-120b'
  const connection = load(path.join('src', 'app', 'api', 'copilot', 'test', 'route.ts')).POST
  const save = load(path.join('src', 'app', 'api', 'settings', 'route.ts')).POST
  const chat = load(path.join('src', 'app', 'api', 'copilot', 'route.ts')).POST
  const replacement = 'SYNTHETIC_REPLACEMENT_KEY'
  const authorizations = []
  const previous = global.fetch
  const request = (url, body) => new NextRequest(`http://localhost:3050${url}`, {
    method: 'POST', body: JSON.stringify(body),
  })
  try {
    global.fetch = async (url, options) => {
      authorizations.push(new Headers(options.headers).get('Authorization'))
      return Response.json(String(url).endsWith('/models')
        ? { data: [] } : { choices: [{ message: { content: 'Synthetic answer' } }] })
    }
    const draft = { provider: 'groq', apiKey: replacement, model: state.settings.aiModel }
    assert.equal((await (await connection(request('/api/copilot/test', draft))).json()).success, true)
    assert.equal(state.settings.aiApiKey, 'SYNTHETIC_AI_VALUE')
    const saved = await save(request('/api/settings', { aiApiKey: replacement }))
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).aiApiKey, '***configured***')
    assert.equal(state.settings.groqApiKey, 'SYNTHETIC_GROQ_VALUE')
    assert.equal((await (await connection(request('/api/copilot/test', { ...draft, apiKey: '***configured***' }))).json()).success, true)
    assert.equal((await (await chat(request('/api/copilot', { messages: [{ role: 'user', content: 'Hello' }] }))).json()).answer, 'Synthetic answer')
    assert.deepEqual(authorizations, Array(3).fill(`Bearer ${replacement}`))
    state.settings.aiApiKey = ''
    await connection(request('/api/copilot/test', { ...draft, apiKey: '***configured***' }))
    await chat(request('/api/copilot', { messages: [{ role: 'user', content: 'Hello' }] }))
    assert.deepEqual(authorizations.slice(-2), Array(2).fill('Bearer SYNTHETIC_GROQ_VALUE'))
  } finally { global.fetch = previous }
})

test('Anthropic connection tests and chat resolve the same model IDs', async () => {
  const { state, load } = fixture()
  state.runs = []
  state.settings.aiProvider = 'anthropic'
  const connection = load(path.join('src', 'app', 'api', 'copilot', 'test', 'route.ts')).POST
  const chat = load(path.join('src', 'app', 'api', 'copilot', 'route.ts')).POST
  const previous = global.fetch
  const request = (url, body) => new NextRequest(`http://localhost:3050${url}`, {
    method: 'POST', body: JSON.stringify(body),
  })

  try {
    let expectedModel
    global.fetch = async (url, options) => {
      assert.equal(new Headers(options.headers).get('x-api-key'), state.settings.aiApiKey)
      if (url === 'https://api.anthropic.com/v1/messages') {
        const payload = JSON.parse(options.body)
        assert.equal(payload.model, expectedModel)
        assert.ok(!('temperature' in payload))
        return Response.json({ content: [{ type: 'text', text: 'Synthetic answer' }], usage: { input_tokens: 120, output_tokens: 30 } })
      }
      assert.equal(url, `https://api.anthropic.com/v1/models/${expectedModel}`)
      return expectedModel === 'claude-sonnet-99-9'
        ? new Response(null, { status: 404 })
        : Response.json({ id: expectedModel })
    }
    for (const [configured, canonical] of [
      ['sonnet-5-5', 'claude-sonnet-5-5'],
      [' claude:sonnet5.5 ', 'claude-sonnet-5-5'],
      ['opus-5.5', 'claude-opus-5-5'],
      ['haiku-5-5', 'claude-haiku-5-5'],
      ['claude-sonnet-5-5', 'claude-sonnet-5-5'],
      ['claude-3-7-sonnet-20250219', 'claude-3-7-sonnet-20250219'],
    ]) {
      expectedModel = canonical
      state.settings.aiModel = configured
      const valid = await (await connection(request('/api/copilot/test', { model: configured }))).json()
      assert.deepEqual(valid, { success: true, message: `Anthropic model ${canonical} is available.` })
      const result = await (await chat(request('/api/copilot', { messages: [{ role: 'user', content: 'Hello' }] }))).json()
      assert.equal(result.answer, 'Synthetic answer')
      assert.deepEqual(state.recordedUsage.at(-1), ['anthropic', canonical, 120, 30])
    }

    expectedModel = 'claude-sonnet-99-9'
    const invalid = await (await connection(request('/api/copilot/test', { model: 'sonnet-99-9' }))).json()
    assert.equal(invalid.success, false)
    assert.match(invalid.message, /not found or is unavailable/)
  } finally { global.fetch = previous }
})

test('Gemini connection tests distinguish provider failures without exposing upstream response bodies', async () => {
  const { state, load } = fixture()
  state.settings.aiProvider = 'google'
  const connection = load(path.join('src', 'app', 'api', 'copilot', 'test', 'route.ts')).POST
  const previous = global.fetch
  const request = () => new NextRequest('http://localhost:3050/api/copilot/test', {
    method: 'POST', body: JSON.stringify({ provider: 'google', model: 'gemini-flash-latest', apiKey: '***configured***' }),
  })
  try {
    let httpStatus = 200
    global.fetch = async (url, options) => {
      const endpoint = new URL(url)
      assert.equal(endpoint.pathname, '/v1beta/models/gemini-flash-latest:generateContent')
      assert.equal(endpoint.searchParams.get('key'), state.settings.aiApiKey)
      assert.equal(options.method, 'POST')
      return Response.json({ error: { message: state.settings.aiApiKey } }, { status: httpStatus })
    }
    assert.deepEqual(await (await connection(request())).json(), {
      success: true, message: 'Connected to Google Gemini (gemini-flash-latest).',
    })
    for (const [status, reason] of [
      [400, /Invalid request or API key/],
      [401, /Authentication failed/],
      [403, /Access denied/],
      [404, /gemini-flash-latest was not found/],
      [429, /Quota or rate limit exceeded/],
      [500, /internal service error/],
      [503, /unavailable or overloaded/],
      [504, /response deadline/],
      [502, /Check Gemini API availability/],
    ]) {
      httpStatus = status
      const result = await (await connection(request())).json()
      assert.equal(result.success, false)
      assert.ok(result.message.includes(`HTTP ${status}`))
      assert.match(result.message, reason)
      assert.equal(result.message.includes(state.settings.aiApiKey), false)
    }
    global.fetch = async () => { throw new DOMException('Operation timed out', 'TimeoutError') }
    const timeout = await (await connection(request())).json()
    assert.equal(timeout.success, false)
    assert.match(timeout.message, /Google Gemini request timed out after 8 seconds/)
  } finally { global.fetch = previous }
})

test('Copilot usage preserves legacy totals and breaks the last seven UTC dates down by provider and model', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-usage-'))
  const data = path.join(folder, 'data')
  const file = path.join(data, 'copilot-usage.json')
  t.after(() => {
    fs.rmSync(file, { force: true })
    fs.rmdirSync(data)
    fs.rmdirSync(folder)
  })
  fs.mkdirSync(data)
  const counts = (requests, promptTokens, completionTokens) => ({
    requests, promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
  })
  const legacy = { '2026-11-11': counts(3, 60, 40), '2026-11-12': counts(1, 25, 5), '2026-11-18': counts(1, 10, 5) }
  fs.writeFileSync(file, JSON.stringify(legacy))
  const cwd = process.cwd
  const load = loader({ '@/lib/auth': { requireRole: async () => ({ role: 'viewer' }) } })
  let recordUsage
  try {
    process.cwd = () => folder
    ;({ recordUsage } = load(path.join('src', 'lib', 'copilot-usage.ts')))
  } finally { process.cwd = cwd }
  const { GET } = load(path.join('src', 'app', 'api', 'copilot', 'usage', 'route.ts'))
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-18T23:59:59Z') })
  recordUsage('anthropic', 'claude-sonnet-5-5', 8, 2)
  recordUsage('anthropic', 'claude-sonnet-5-5', 10, 1)
  recordUsage('anthropic', 'claude-opus-5-5', 30, 7)
  recordUsage('custom', 'claude-sonnet-5-5', 3, 1)

  const request = new NextRequest('http://localhost:3050/api/copilot/usage')
  const summary = await (await GET(request)).json()
  assert.deepEqual(summary.today, counts(5, 61, 16))
  assert.deepEqual(summary.total, counts(9, 146, 61))
  assert.deepEqual(summary.last7Days.map(day => day.date), [
    '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18',
  ])
  const row = (date, provider, model, usage) => ({ date, provider, model, ...usage })
  assert.deepEqual(summary.last7DaysByModel, [
    row('2026-11-18', 'anthropic', 'claude-opus-5-5', counts(1, 30, 7)),
    row('2026-11-18', 'anthropic', 'claude-sonnet-5-5', counts(2, 18, 3)),
    row('2026-11-18', 'custom', 'claude-sonnet-5-5', counts(1, 3, 1)),
    row('2026-11-18', null, null, counts(1, 10, 5)),
    row('2026-11-12', null, null, counts(1, 25, 5)),
  ])

  t.mock.timers.tick(1000)
  recordUsage('anthropic', 'claude-sonnet-5-5', 0, 0)
  const tomorrow = await (await GET(request)).json()
  assert.deepEqual(tomorrow.today, counts(1, 0, 0))
  assert.deepEqual(tomorrow.last7DaysByModel[0], row('2026-11-19', 'anthropic', 'claude-sonnet-5-5', counts(1, 0, 0)))
  assert.ok(tomorrow.last7DaysByModel.every(entry => entry.date > '2026-11-12'))

  const loadPage = loader({
    '@/components/settings/UpdaterPanel': { __esModule: true, default: () => null },
    swr: { __esModule: true, default: url => ({ data: url === '/api/copilot/usage' ? summary : {} }) },
    'next/navigation': { useSearchParams: () => new URLSearchParams('tab=usage') },
  })
  const Page = loadPage(path.join('src', 'app', '(dashboard)', 'settings', 'page.tsx')).default
  const html = renderToStaticMarkup(React.createElement(Page))
  assert.match(html, /Usage by date and model/)
  assert.match(html, /<h3[^>]*>AI Copilot<\/h3>/)
  assert.match(html, /Audit Log/)
  assert.doesNotMatch(html, /Token Usage<\/button>/)
  assert.match(html, /claude-sonnet-5-5/)
  assert.match(html, /Model not recorded/)
  assert.match(html, /Prompt tokens/)
  assert.match(html, /Completion tokens/)
})

test('overview initial markup does not embed a changing server/client clock in metric links', () => {
  const load = loader({
    swr: { __esModule: true, default: () => ({ data: undefined, isLoading: true, mutate() {} }) },
  })
  const Page = load(path.join('src', 'app', '(dashboard)', 'overview', 'page.tsx')).default
  const previous = Date.now
  try {
    Date.now = () => 1800000000000
    const server = renderToStaticMarkup(React.createElement(Page))
    Date.now = () => 1800000002000
    assert.equal(renderToStaticMarkup(React.createElement(Page)), server)
  } finally { Date.now = previous }
})

test('team identifies the super-admin and prevents another admin from editing or removing it', () => {
  const users = [
    { id: 'owner', name: 'Owner', email: 'owner@example.test', role: 'admin', active: true, superAdmin: true, createdAt: '2026-01-01T00:00:00Z' },
    { id: 'admin', name: 'Admin', email: 'admin@example.test', role: 'admin', active: true, createdAt: '2026-01-01T00:00:00Z' },
  ]
  const load = loader({
    swr: { __esModule: true, default: url => ({
      data: url === '/api/users' ? users : { id: 'admin', role: 'admin' }, mutate() {},
    }) },
  })
  const Page = load(path.join('src', 'app', '(dashboard)', 'team', 'page.tsx')).default
  const html = renderToStaticMarkup(React.createElement(Page))
  assert.match(html, /Super Admin/)
  assert.match(html, /<button[^>]*disabled[^>]*>Edit<\/button>/)
  assert.match(html, /<button[^>]*aria-label="Delete Owner"[^>]*disabled/)
})

test('failed HTTP requests and malformed lists do not resolve as successful data', async () => {
  const { fetchJson, fetchList } = loader()(path.join('src', 'lib', 'fetch-json.ts'))
  const { fetchAnalyticsSummary } = loader()(path.join('src', 'lib', 'analytics-client.ts'))
  const previous = global.fetch
  try {
    global.fetch = async () => Response.json({ error: 'Synthetic rejection' }, { status: 403 })
    await assert.rejects(() => fetchJson('/synthetic'), /Synthetic rejection/)
    global.fetch = async () => new Response('Unavailable', { status: 503 })
    await assert.rejects(() => fetchJson('/synthetic'), /503/)
    global.fetch = async () => Response.json({ error: 'Not a list' })
    await assert.rejects(() => fetchList('/synthetic'), /Expected a list/)
    global.fetch = async () => Response.json([])
    assert.deepEqual(await fetchList('/synthetic'), [])
    await assert.rejects(() => fetchAnalyticsSummary('/synthetic'), /Invalid analytics summary/)
  } finally { global.fetch = previous }
})

test('dashboard failures render explicit errors rather than clean or empty success states', () => {
  const load = loader({
    swr: { __esModule: true, default: () => ({ data: undefined, error: new Error('Synthetic outage'), isLoading: false, mutate() {} }) },
    'next/navigation': { useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, refresh() {} }) },
  })
  for (const [page, message] of [
    ['overview', /Unable to load runs/], ['analytics', /Unable to load analytics/],
    ['team', /Unable to load users/], ['settings', /Unable to load settings/],
  ]) {
    const Page = load(path.join('src', 'app', '(dashboard)', page, 'page.tsx')).default
    const html = renderToStaticMarkup(React.createElement(Page))
    assert.match(html, message)
    assert.doesNotMatch(html, /No runs yet|No users found|Saved!|Elite/)
  }
})
