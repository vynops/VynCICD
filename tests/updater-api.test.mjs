import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { NextRequest, NextResponse } = require('next/server')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const root = fileURLToPath(new URL('..', import.meta.url))

function fixture() {
  const state = { role: 'admin', superAdmin: true, mustChangePassword: false, calls: [], auditEvents: [], auditWrites: [] }
  const config = { enabled: false }
  function load(relative) {
    const filename = path.join(root, ...relative.split('/'))
    const compiled = new Module(filename)
    compiled.filename = filename
    compiled.paths = Module._nodeModulePaths(path.dirname(filename))
    compiled.require = name => {
      if (name === 'swr') return { __esModule: true, default: url => ({
        data: url === '/api/updater' ? state.updater : state.audit ?? { events: [], updaterAuditError: null },
        error: state.statusError, mutate() {},
      }) }
      if (name === '@/lib/fetch-json') return { fetchJson() { throw new Error('Unexpected SSR fetch') } }
      if (name === '@/lib/doc-store') return load('src/lib/doc-store.ts')
      if (name === '@/lib/auth') {
        const requireRole = async (_req, minimum) => {
          assert.equal(minimum, 'admin')
          if (!state.role) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
          if (state.role !== 'admin' || state.mustChangePassword) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
          return { id: 'synthetic-admin', role: state.role, sessionVersion: 7 }
        }
        return {
          requireRole,
          requireSuperAdmin: async req => {
            const auth = await requireRole(req, 'admin')
            if (auth instanceof NextResponse) return auth
            return state.superAdmin ? auth : NextResponse.json({ error: 'Super-admin access is required.' }, { status: 403 })
          },
        }
      }
      if (name === '@/lib/updater-server') return {
        loadConfig: () => config,
        updaterStatus: () => ({ enabled: false, installed: null, baselineError: 'Unknown', audit: [] }),
        checkRelease: (...args) => { state.calls.push(['check', ...args]); return { enabled: false } },
        approve: (...args) => { state.calls.push(['approve', ...args]); return { job: { status: 'queued' } } },
      }
      if (name === '@/lib/user-store') return {
        listUsers: () => [{ id: 'synthetic-admin', name: 'Ops Admin', email: 'ops@example.test' }],
      }
      if (name === '@/lib/audit-store') {
        const matchesAudit = (event, query = '') => {
          const search = query.trim().toLowerCase()
          return !search || [event.actor, event.actorName, event.action, event.result, event.detail, event.ip]
            .some(value => typeof value === 'string' && value.toLowerCase().includes(search))
        }
        return {
          matchesAudit,
          recordAuditBestEffort: (...event) => state.auditWrites.push(event.slice(0, 4)),
          readAudit: (limit, query = '', actorNames) => state.auditEvents
            .map(event => ({ ...event, actorName: actorNames?.get(event.actor) ?? event.actor }))
            .filter(event => matchesAudit(event, query))
            .slice(0, limit),
        }
      }
      return require(name)
    }
    compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
      fileName: filename,
    }).outputText, filename)
    return compiled.exports
  }
  function request(body, origin = 'http://localhost:3050', headers = {}) {
    return new NextRequest('http://localhost:3050/api/updater', {
      method: 'POST', headers: { origin, host: 'localhost:3050', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
  }
  return { state, config, load, request }
}

test('updater and audit routes require a current unrestricted admin before any operation', async () => {
  const f = fixture()
  const updater = f.load('src/app/api/updater/route.ts'), audit = f.load('src/app/api/audit/route.ts')
  for (const role of [null, 'viewer', 'editor', 'admin']) {
    f.state.role = role
    f.state.mustChangePassword = role === 'admin'
    const expected = role ? 403 : 401
    assert.equal((await updater.GET(f.request({}))).status, expected)
    assert.equal((await updater.POST(f.request({ action: 'approve', id: 'x', confirmation: 'yes' }))).status, expected)
    assert.equal((await audit.GET(f.request({}))).status, expected)
  }
  assert.equal(f.state.calls.length, 0)
  f.state.role = 'admin'
  f.state.mustChangePassword = false
  const status = await (await updater.GET(f.request({}))).json()
  assert.equal(status.enabled, false)
  assert.equal(status.installed, null)
  assert.equal((await audit.GET(f.request({}))).status, 200)
})

test('mutations reject cross-origin and malformed input; explicit approval forwards authenticated actor/version', async () => {
  const f = fixture(), updater = f.load('src/app/api/updater/route.ts')
  assert.equal((await updater.POST(f.request({ action: 'verify' }, 'https://other.example'))).status, 403)
  for (const body of [null, [], {}, { action: 'enable' }, { action: 'approve', id: 7, confirmation: true }]) {
    assert.equal((await updater.POST(f.request(body))).status, 400)
  }
  assert.equal(f.state.calls.length, 0)
  assert.equal((await updater.POST(f.request({ action: 'verify' }))).status, 200)
  assert.deepEqual(f.state.calls[0], ['check', f.config, 'synthetic-admin', true])
  assert.equal((await updater.POST(f.request({ action: 'approve', id: 'verified-id', confirmation: 'exact phrase' }))).status, 200)
  assert.deepEqual(f.state.calls[1], ['approve', f.config, { id: 'synthetic-admin', sessionVersion: 7 }, 'verified-id', 'exact phrase'])
})

test('updater compares the public host and protocol, rejecting forged or ambiguous origins', async () => {
  const f = fixture(), updater = f.load('src/app/api/updater/route.ts')
  assert.equal((await updater.POST(f.request({ action: 'verify' }, 'http://127.0.0.1:3050', {
    host: '127.0.0.1:3050',
  }))).status, 200)
  assert.equal((await updater.POST(f.request({ action: 'verify' }, 'https://example.test', {
    host: 'example.test', 'x-forwarded-proto': 'https',
  }))).status, 200)
  for (const [origin, headers] of [
    ['http://localhost:3050', { host: '127.0.0.1:3050' }],
    ['https://other.example', { host: 'example.test', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'other.example' }],
    ['http://example.test', { host: 'example.test', 'x-forwarded-proto': 'https' }],
    ['https://example.test', { host: 'example.test', 'x-forwarded-proto': 'https, http' }],
    ['http://localhost:3050', { host: 'user@localhost:3050' }],
    ['http://localhost:3050', { host: '' }],
  ]) {
    assert.equal((await updater.POST(f.request({ action: 'verify' }, origin, headers))).status, 403)
  }
  assert.equal(f.state.calls.length, 2)
})

test('ordinary admins can check releases but only a super-admin can verify or approve', async () => {
  const f = fixture(), updater = f.load('src/app/api/updater/route.ts')
  f.state.superAdmin = false
  assert.equal((await updater.GET(f.request({}))).status, 200)
  assert.equal((await updater.POST(f.request({ action: 'check' }))).status, 200)
  for (const body of [{ action: 'verify' }, { action: 'approve', id: 'x', confirmation: 'yes' }]) {
    const response = await updater.POST(f.request(body))
    assert.equal(response.status, 403)
    assert.match((await response.json()).error, /Super-admin/)
  }
  assert.deepEqual(f.state.calls, [['check', f.config, 'synthetic-admin', false]])
  assert.deepEqual(f.state.auditWrites, [
    ['synthetic-admin', 'release.verify', 'denied', 'reason=super_admin_required'],
    ['synthetic-admin', 'installation.approve', 'denied', 'reason=super_admin_required'],
  ])
  f.state.superAdmin = true
  assert.equal((await updater.POST(f.request({ action: 'verify' }))).status, 200)
  assert.equal((await updater.POST(f.request({ action: 'approve', id: 'x', confirmation: 'yes' }))).status, 200)
})

test('settings audit persists metadata without configuration values and corrupt logs fail explicitly', () => {
  const f = fixture(), cwd = process.cwd()
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-audit-'))
  try {
    process.chdir(directory)
    const store = f.load('src/lib/audit-store.ts')
    store.recordAudit('synthetic-admin', 'settings.save', 'requested')
    store.recordAudit('synthetic-admin', 'settings.save', 'succeeded')
    assert.deepEqual(store.readAudit().map(event => event.result), ['succeeded', 'requested'])
    assert.deepEqual(store.readAudit(1, 'settings.save').map(event => event.result), ['succeeded'])
    assert.deepEqual(store.readAudit(1, 'not-present'), [])
    assert.equal(store.readAudit()[0].actor, 'synthetic-admin')
    const proxied = new Request('http://localhost/', { headers: { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1, 203.0.113.7' } })
    store.recordAudit('synthetic-admin', 'auth.login', 'succeeded', '', proxied)
    const forwarded = new Request('http://localhost/', { headers: { 'x-forwarded-for': '198.51.100.1, 192.0.2.9' } })
    store.recordAudit('synthetic-admin', 'auth.logout', 'succeeded', '', forwarded)
    store.recordAudit('runner', 'pipeline.run.stage', 'succeeded')
    const [noRequest, rightmost, realIp] = store.readAudit(3, '', new Map([['synthetic-admin', 'Ops Admin <ops@example.test>']]))
    assert.equal(realIp.ip, '203.0.113.7')
    assert.equal(rightmost.ip, '192.0.2.9')
    assert.equal(noRequest.ip, '')
    assert.equal(realIp.actorName, 'Ops Admin <ops@example.test>')
    assert.equal(noRequest.actorName, 'runner')
    assert.deepEqual(store.readAudit(5, '192.0.2.9').map(event => event.action), ['auth.logout'])
    assert.equal(store.readAudit(5, 'ops admin', new Map([['synthetic-admin', 'Ops Admin']])).length, 4)
    fs.appendFileSync(path.join(directory, 'data', 'audit.jsonl'), 'corrupt')
    assert.throws(() => store.readAudit(), /JSON/)
  } finally {
    process.chdir(cwd)
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('audit API searches retained events, caps result counts, and rejects invalid query limits', async () => {
  const f = fixture()
  f.state.auditEvents = [
    { id: 'a', at: '2026-01-03T00:00:00Z', actor: 'admin', action: 'user.create', result: 'succeeded', detail: 'target=u1' },
    { id: 'b', at: '2026-01-02T00:00:00Z', actor: 'runner', action: 'pipeline.run.complete', result: 'failed', detail: 'run=r1' },
    { id: 'c', at: '2026-01-01T00:00:00Z', actor: 'admin', action: 'settings.save', result: 'succeeded', detail: '' },
  ]
  const { GET } = f.load('src/app/api/audit/route.ts')
  const result = await GET(new NextRequest('http://localhost:3050/api/audit?limit=1&q=pipeline'))
  assert.deepEqual((await result.json()).events.map(event => event.id), ['b'])
  f.state.auditEvents[2].actor = 'synthetic-admin'
  const named = await (await GET(new NextRequest('http://localhost:3050/api/audit?q=ops%20admin'))).json()
  assert.deepEqual(named.events.map(event => [event.id, event.actorName]), [['c', 'Ops Admin <ops@example.test>']])
  for (const query of ['limit=0', 'limit=1001', 'limit=1.5', `q=${'x'.repeat(201)}`]) {
    assert.equal((await GET(new NextRequest(`http://localhost:3050/api/audit?${query}`))).status, 400)
  }
})

test('settings panel keeps approval disabled by default and reports failed status as unknown', () => {
  const f = fixture()
  f.state.updater = {
    enabled: false, installed: null, baselineError: 'Unknown signed baseline', worker: 'unknown/offline',
    check: null, job: null, verification: {
      id: 'verified', at: Date.now(), version: 'v1.0.0', commit: 'a'.repeat(40), confirmation: 'INSTALL v1.0.0 aaaaaaaaaaaa',
    },
  }
  const Panel = f.load('src/components/settings/UpdaterPanel.tsx').default
  let html = renderToStaticMarkup(React.createElement(Panel, { isAdmin: true, isSuperAdmin: true }))
  assert.match(html, /Disabled by default/)
  assert.match(html, /<button[^>]*disabled[^>]*>Approve this installation/)
  assert.match(html, /Run read-only verification in this session/)
  f.state.statusError = new Error('Synthetic status failure')
  html = renderToStaticMarkup(React.createElement(Panel, { isAdmin: true, isSuperAdmin: true }))
  assert.match(html, /Installation: Unknown/)
  assert.match(html, /Updater status failed/)
  f.state.statusError = undefined
  html = renderToStaticMarkup(React.createElement(Panel, { isAdmin: true, isSuperAdmin: false }))
  assert.match(html, /<button[^>]*disabled[^>]*>Read-only verification/)
  assert.match(html, /Only the designated super-admin/)
  assert.doesNotMatch(html, /Approve this installation/)
})

test('audit log tab lists events in a scrollable table and reports load failures', () => {
  const f = fixture()
  const Panel = f.load('src/components/settings/HistoryLogPanel.tsx').default
  assert.match(renderToStaticMarkup(React.createElement(Panel, { isAdmin: false })), /administrator is required to view the audit log/)
  f.state.statusError = new Error('Synthetic audit failure')
  let html = renderToStaticMarkup(React.createElement(Panel, { isAdmin: true }))
  assert.match(html, /Audit log could not be loaded/)
  f.state.statusError = undefined
  f.state.audit = {
    events: [{ id: 'event', at: '2026-01-01', actor: 'admin', action: 'settings.save', result: 'succeeded' }],
    updaterAuditError: null,
  }
  html = renderToStaticMarkup(React.createElement(Panel, { isAdmin: true }))
  assert.match(html, />Audit Log<\/h3>/)
  assert.match(html, /aria-label="Search audit log"/)
  assert.match(html, /aria-label="Audit log entries"[^>]*overflow-y-auto/)
})
