import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, after } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-platform-'))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))

function loadTs(relativePath, mocks = {}) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('@/')) return loadTs(`src/${name.slice(2)}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

const importFile = (...parts) => import(pathToFileURL(path.join(root, ...parts)).href)
const spec = loadTs('src/lib/pipeline-spec.ts')
const tspec = loadTs('src/lib/template-spec.ts')

const version = (v, body, inputs = [], extra = {}) => ({ version: v, body, inputs, publishedAt: 't', publishedBy: 'u', ...extra })
const template = (name, kind, versions, extra = {}) => ({ id: name, name, kind, description: '', versions, createdAt: 't', updatedAt: 't', ...extra })

const nodeBuild = template('node-build', 'stages', [
  version('1.0.0', 'stages:\n  - name: install\n    run: npm ci\n  - name: test\n    run: npm test\n'),
  version('1.2.0', [
    'stages:',
    '  - name: install',
    '    run: npm ci --registry ${{ inputs.registry }}',
    '    image: "node:${{ inputs.node }}"',
    '  - name: test',
    '    run: npm test',
    '    retryCount: 1',
  ].join('\n') + '\n', [
    { name: 'node', type: 'number', required: true },
    { name: 'registry', type: 'string', default: 'https://registry.npmjs.org' },
  ]),
  version('1.3.0', 'stages:\n  - name: broken\n    run: x\n', [], { deprecated: true }),
  version('2.0.0', 'stages:\n  - name: all\n    run: make\n'),
])

// ── Template versions and inputs ─────────────────────────────────────────────

test('template version ranges pick the highest matching non-deprecated version', () => {
  assert.equal(tspec.versionMatches('^1.2', '1.9.0'), true)
  assert.equal(tspec.versionMatches('^1.2', '2.0.0'), false)
  assert.equal(tspec.versionMatches('~1.2.0', '1.3.0'), false)
  assert.equal(tspec.versionMatches('^0.2.1', '0.3.0'), false)
  assert.equal(tspec.versionMatches('1.2.0', '1.2.0'), true)

  const range = tspec.resolveTemplateRef([nodeBuild], 'node-build@^1')
  assert.equal(range.ok, true)
  assert.equal(range.ref, 'node-build@1.2.0', 'ranges skip the deprecated 1.3.0')
  const pinned = tspec.resolveTemplateRef([nodeBuild], 'node-build@1.3.0')
  assert.equal(pinned.ref, 'node-build@1.3.0')
  assert.match(pinned.warning, /deprecated/)
  assert.equal(tspec.resolveTemplateRef([nodeBuild], 'node-build@latest').ref, 'node-build@2.0.0')
  assert.match(tspec.resolveTemplateRef([nodeBuild], 'nope@1').error, /Unknown template "nope"/)
  assert.match(tspec.resolveTemplateRef([nodeBuild], 'node-build@^3').error, /no published version matching "\^3"/)
  assert.match(tspec.resolveTemplateRef([nodeBuild], 'node-build').error, /<template>@<version>/)
  assert.match(tspec.resolveTemplateRef([nodeBuild], 'node-build@>=1').error, /Invalid version/)
})

test('template inputs are type-checked, required, defaulted and only substituted into strings', () => {
  const declared = [
    { name: 'node', type: 'number', required: true },
    { name: 'lint', type: 'boolean', default: false },
    { name: 'tag', type: 'string' },
  ]
  assert.deepEqual(tspec.resolveInputs(declared, { node: '20' }, 'x'), { ok: true, values: { node: 20, lint: false } })
  const bad = tspec.resolveInputs(declared, { node: 'twenty', extra: 1, lint: 'maybe' }, 'Stage 1')
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some(e => /unknown input "extra"/.test(e)))
  assert.ok(bad.errors.some(e => /input "node" must be a number/.test(e)))
  assert.ok(bad.errors.some(e => /input "lint" must be a boolean/.test(e)))
  assert.match(tspec.resolveInputs(declared, {}, 'x').errors[0], /input "node" is required/)
  assert.match(tspec.resolveInputs(declared, ['a'], 'x').errors[0], /"with" must be a mapping/)

  const errors = []
  const out = tspec.substituteInputs({ run: 'echo ${{ inputs.tag }}', '${{ inputs.tag }}': 'k', n: 3, list: ['${{inputs.tag}}'] },
    { tag: 'a: b\nc' }, ['tag'], errors)
  assert.deepEqual(errors, [])
  assert.equal(out.run, 'echo a: b\nc')
  assert.ok(Object.hasOwn(out, '${{ inputs.tag }}'), 'keys are never substituted')
  assert.equal(out.n, 3)
  assert.deepEqual(out.list, ['a: b\nc'])
  tspec.substituteInputs('${{ secrets.x }} ${{ inputs.nope }}', {}, ['tag'], errors)
  assert.equal(errors.length, 2)

  assert.equal(tspec.normalizeTemplateInputs([{ name: 'n', type: 'number', default: 'x' }]).ok, false)
  assert.equal(tspec.normalizeTemplateInputs([{ name: 'n' }, { name: 'n' }]).ok, false)
})

// ── Expansion in parsePipelineYaml ───────────────────────────────────────────

test('uses: expands a stages template with prefixed names, inputs and rewired needs', () => {
  const yaml = [
    'stages:',
    '  - name: lint',
    '    run: npm run lint',
    '  - name: ci',
    '    uses: node-build@^1.2',
    '    with: { node: 20 }',
    '    needs: [lint]',
    '  - name: package',
    '    run: npm pack',
    '    needs: [ci]',
  ].join('\n')
  const result = spec.parsePipelineYaml(yaml, { templates: [nodeBuild] })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.deepEqual(result.stages.map(s => s.name), ['lint', 'ci-install', 'ci-test', 'package'])
  const byName = Object.fromEntries(result.stages.map(s => [s.name, s]))
  assert.equal(byName['ci-install'].run, 'npm ci --registry https://registry.npmjs.org')
  assert.equal(byName['ci-install'].image, 'node:20')
  assert.equal(byName['ci-test'].retryCount, 1, 'non-string fields are kept as-is')
  assert.deepEqual(byName['ci-install'].dependsOn, ['lint'])
  assert.deepEqual(byName['ci-test'].dependsOn, ['ci-install'])
  assert.deepEqual(byName.package.dependsOn, ['ci-test'], 'needs on the uses stage means after its last stage')
  assert.deepEqual(result.templates, ['node-build@1.2.0'])

  const linear = spec.parsePipelineYaml('stages:\n  - uses: node-build@1.0.0\n  - name: ship\n    run: x\n', { templates: [nodeBuild] })
  assert.equal(linear.ok, true)
  assert.deepEqual(linear.stages.map(s => s.name), ['node-build-install', 'node-build-test', 'ship'])
})

test('uses: reports unknown templates, versions, inputs and missing template support clearly', () => {
  const parse = (yaml, templates = [nodeBuild]) => spec.parsePipelineYaml(yaml, { templates })
  const unknown = parse('stages:\n  - uses: nope@1\n')
  assert.equal(unknown.ok, false)
  assert.match(unknown.errors[0].message, /Unknown template "nope"/)
  assert.equal(unknown.errors[0].line, 2)
  assert.match(parse('stages:\n  - uses: node-build@^9\n').errors[0].message, /no published version matching/)
  assert.match(parse('stages:\n  - uses: node-build@^1.2\n').errors[0].message, /input "node" is required/)
  assert.match(parse('stages:\n  - uses: node-build@^1.2\n    with: { node: 20, colour: red }\n').errors[0].message, /unknown input "colour"/)
  assert.match(parse('stages:\n  - uses: node-build@1.0.0\n    run: extra\n').errors[0].message, /unknown key "run" next to "uses"/)
  assert.match(spec.parsePipelineYaml('stages:\n  - uses: node-build@1\n').errors[0].message, /templates are not available/)
  const dup = parse('stages:\n  - name: node-build-install\n    run: x\n  - uses: node-build@1.0.0\n')
  assert.match(dup.errors[0].message, /Duplicate stage name "node-build-install" after expanding/)
  const wrongKind = parse('extends: node-build@1.0.0\n')
  assert.match(wrongKind.errors[0].message, /"extends" needs a pipeline template/)
})

test('extends: merges pipeline template stages with overrides and records nested template versions', () => {
  const base = template('service', 'pipeline', [version('1.0.0', [
    'executor: kubernetes',
    'stages:',
    '  - uses: node-build@1.0.0',
    '  - name: deploy',
    '    type: deploy',
    '    environment: ${{ inputs.env }}',
    '    manifest: k8s/',
  ].join('\n') + '\n', [{ name: 'env', type: 'string', required: true }])])
  const templates = [nodeBuild, base]
  const result = spec.parsePipelineYaml([
    'extends: service@^1',
    'with: { env: staging }',
    'stages:',
    '  - name: node-build-test',
    '    run: npm run test:ci',
    '  - name: smoke',
    '    run: ./smoke.sh',
  ].join('\n'), { templates, environments: ['staging'] })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.deepEqual(result.stages.map(s => s.name), ['node-build-install', 'node-build-test', 'deploy', 'smoke'])
  assert.equal(result.stages[1].run, 'npm run test:ci', 'file stages override template stages of the same name')
  assert.equal(result.stages[2].environment, 'staging')
  assert.equal(result.executor, 'kubernetes')
  assert.deepEqual(result.templates, ['service@1.0.0', 'node-build@1.0.0'])

  // Server-side checks run on the resolved stages: the template's deploy environment must exist.
  const badEnv = spec.parsePipelineYaml('extends: service@1.0.0\nwith: { env: prod }\n', { templates, environments: ['staging'] })
  assert.equal(badEnv.ok, false)
  assert.match(badEnv.errors[0].message, /environment "prod" does not exist/)

  const ui = spec.resolveUiPipeline({ stages: [{ name: 'ci', type: 'run', uses: 'node-build@1.0.0' }, { name: 'ship', type: 'run', run: 'x', dependsOn: ['ci'] }] }, { templates })
  assert.equal(ui.ok, true, JSON.stringify(ui.errors))
  assert.deepEqual(ui.stages.map(s => [s.name, s.dependsOn]), [['ci-install', []], ['ci-test', ['ci-install']], ['ship', ['ci-test']]])
})

test('template cycles and excessive nesting are rejected', () => {
  const a = template('a', 'stages', [version('1.0.0', 'stages:\n  - uses: b@1\n')])
  const b = template('b', 'stages', [version('1.0.0', 'stages:\n  - uses: a@1\n')])
  const cycle = spec.parsePipelineYaml('stages:\n  - uses: a@1\n', { templates: [a, b] })
  assert.equal(cycle.ok, false)
  assert.match(cycle.errors[0].message, /template cycle a -> b -> a/)

  const chain = ['t1', 't2', 't3', 't4'].map((name, i, all) => template(name, 'stages', [version('1.0.0',
    i < all.length - 1 ? `stages:\n  - uses: ${all[i + 1]}@1\n` : 'stages:\n  - name: leaf\n    run: x\n')]))
  const deep = spec.parsePipelineYaml('stages:\n  - uses: t1@1\n', { templates: chain })
  assert.equal(deep.ok, false)
  assert.match(deep.errors[0].message, /nested at most 3 levels/)
  const shallow = spec.parsePipelineYaml('stages:\n  - uses: t2@1\n', { templates: chain })
  assert.equal(shallow.ok, true, JSON.stringify(shallow.errors))
  assert.deepEqual(shallow.stages.map(s => s.name), ['t2-t3-t4-leaf'])
})

test('published template versions are immutable; only deprecation can change', () => {
  const store = loadTs('src/lib/template-store.ts', { '@/lib/doc-store': { databaseEnabled: () => false, dbLoad() {}, dbSave() {} } })
  const templates = []
  const first = store.publishTemplateVersion(templates, { name: 'lib', kind: 'stages', version: '1.0.0', body: 'stages:\n  - name: a\n    run: x\n' }, 'alice')
  assert.equal(first.ok, true, first.error)
  const again = store.publishTemplateVersion(templates, { name: 'lib', version: '1.0.0', body: 'stages:\n  - name: b\n    run: y\n' }, 'alice')
  assert.equal(again.status, 409)
  assert.match(again.error, /already published/)
  assert.equal(templates[0].versions[0].body, 'stages:\n  - name: a\n    run: x\n')
  assert.equal(store.publishTemplateVersion(templates, { name: 'lib', version: '0.9.0', body: 'stages:\n  - name: a\n    run: x\n' }, 'a').status, 409)
  assert.match(store.publishTemplateVersion(templates, { name: 'lib', kind: 'pipeline', version: '2.0.0', body: 'stages:\n  - name: a\n    run: x\n' }, 'a').error, /cannot change/)
  const invalid = store.publishTemplateVersion(templates, { name: 'lib', version: '1.1.0', body: 'stages:\n  - name: a\n    run: ${{ inputs.undeclared }}\n' }, 'a')
  assert.equal(invalid.status, 400)
  assert.match(invalid.error, /undeclared input/)
  const selfRef = store.publishTemplateVersion(templates, { name: 'lib', version: '1.1.0', body: 'stages:\n  - uses: lib@1\n' }, 'a')
  assert.match(selfRef.error, /template cycle/)
  assert.equal(store.publishTemplateVersion(templates, { name: 'lib', version: '1.1.0', body: 'stages:\n  - name: a\n    run: z\n' }, 'a').ok, true)

  assert.match(store.setTemplateDeprecation(templates[0], { deprecated: true, body: 'x' }).error, /immutable/)
  const dep = store.setTemplateDeprecation(templates[0], { deprecated: true, version: '1.1.0', message: 'use 2.x' })
  assert.equal(dep.ok, true)
  assert.equal(templates[0].versions[1].deprecated, true)
  assert.equal(templates[0].versions[1].body, 'stages:\n  - name: a\n    run: z\n')
  assert.equal(tspec.resolveTemplateRef(templates, 'lib@^1').ref, 'lib@1.0.0')
  assert.equal(store.setTemplateDeprecation(templates[0], { deprecated: true, version: '9.9.9' }).status, 404)
})

// ── High availability ────────────────────────────────────────────────────────

class FakeLockClient {
  constructor(db) { this.db = db; this.listeners = {}; this.ended = false; this.pid = ++db.nextPid; this.failHeartbeat = false }
  async connect() { if (this.db.down) throw new Error('connection refused') }
  on(event, fn) { this.listeners[event] = fn }
  async end() { this.ended = true }
  emit(event, arg) { this.listeners[event]?.(arg) }
  async query(sql) {
    if (this.db.down) throw new Error('connection terminated')
    if (sql.includes('pg_try_advisory_lock')) {
      if (this.db.holder === null) this.db.holder = this.pid
      return { rows: [{ locked: this.db.holder === this.pid, pid: this.pid }] }
    }
    if (sql.includes('count(*)')) {
      if (this.failHeartbeat) return new Promise(() => {})
      return { rows: [{ held: this.db.holder === this.pid ? 1 : 0 }] }
    }
    if (sql.includes('pg_stat_activity')) return { rows: this.db.holder ? [{ application_name: 'vyncicd-ha:other', address: '10.0.0.2', backend_start: '2024-01-01T00:00:00Z' }] : [] }
    if (sql.includes('SELECT 1 FROM pg_locks')) return { rows: this.db.holder === this.pid ? [{}] : [] }
    throw new Error(`unexpected query ${sql}`)
  }
}

function electorHarness(overrides = {}) {
  delete globalThis.__vyncicdHa
  const { LeaderElector } = loadTs('src/lib/ha-leader.ts')
  const db = { holder: null, nextPid: 0, down: false }
  const timers = []
  const calls = { leader: 0, fence: 0, exit: [], clients: [] }
  let writeFence = null
  const elector = new LeaderElector({
    instanceId: 'node-a',
    createClient: () => { const c = new FakeLockClient(db); calls.clients.push(c); return c },
    onLeader: async () => { calls.leader++ },
    onFence: () => { calls.fence++ },
    installWriteFence: check => { writeFence = check },
    exit: code => calls.exit.push(code),
    heartbeatTimeoutMs: 20,
    log: () => {},
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t },
    clearTimer: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1) },
    ...overrides,
  })
  const tick = async () => { const t = timers.shift(); assert.ok(t, 'a timer is scheduled'); t.fn(); await new Promise(r => setTimeout(r, 0)) }
  return { elector, db, timers, calls, tick, writeFence: () => writeFence }
}
after(() => { delete globalThis.__vyncicdHa })

test('leader election: standby until the advisory lock is acquired, then hydrate and lead', async () => {
  const state = loadTs('src/lib/ha-state.ts')
  const h = electorHarness()
  h.db.holder = 999 // another instance leads
  await h.elector.start()
  assert.equal(state.haState().role, 'standby')
  assert.equal(h.calls.leader, 0, 'standby never hydrates')
  assert.equal(state.haState().leader.instance, 'other')
  assert.equal(h.timers.length, 1, 'retry scheduled')

  h.db.down = true
  await h.tick()
  assert.equal(state.haState().role, 'standby')
  assert.match(state.haState().lastError, /connection terminated/)
  assert.equal(h.calls.clients[0].ended, true, 'a broken connection is replaced')

  h.db.down = false
  h.db.holder = null // the old leader went away
  await h.tick()
  assert.equal(state.haState().role, 'leader')
  assert.equal(h.calls.leader, 1)
  assert.equal(state.haState().leader.instance, 'node-a')
  assert.equal(state.haUnavailable(), null)

  await h.tick() // heartbeat
  assert.equal(state.haState().role, 'leader')
  assert.equal(h.timers.length, 1)
  await h.writeFence()({ query: (sql, params) => h.calls.clients.at(-1).query(sql, params) })
  h.elector.stop()
})

test('leader election: fencing on lost lock, dropped connection, hung heartbeat and stale write', async () => {
  const state = loadTs('src/lib/ha-state.ts')
  const lead = async () => { const h = electorHarness(); await h.elector.start(); assert.equal(state.haState().role, 'leader'); return h }

  const lost = await lead()
  lost.db.holder = 12345
  await lost.tick()
  assert.equal(state.haState().role, 'fenced')
  assert.deepEqual(lost.calls.exit, [1])
  assert.equal(lost.calls.fence, 1)
  assert.equal(lost.timers.length, 0, 'no further election work after fencing')
  assert.equal(state.haUnavailable().status, 'fenced')

  const dropped = await lead()
  dropped.calls.clients[0].emit('end')
  assert.equal(state.haState().role, 'fenced')
  assert.match(state.haState().lastError, /connection closed/)
  assert.deepEqual(dropped.calls.exit, [1])

  const errored = await lead()
  errored.calls.clients[0].emit('error', new Error('socket hang up'))
  assert.match(state.haState().lastError, /socket hang up/)
  assert.deepEqual(errored.calls.exit, [1])

  const hung = await lead()
  hung.calls.clients[0].failHeartbeat = true
  hung.timers.shift().fn()
  await new Promise(r => setTimeout(r, 60))
  assert.equal(state.haState().role, 'fenced')
  assert.match(state.haState().lastError, /timed out/)

  const stale = await lead()
  stale.db.holder = 777
  await assert.rejects(stale.writeFence()({ query: (sql, params) => stale.calls.clients[0].query(sql, params) }), /no longer the leader/)
  assert.equal(state.haState().role, 'fenced')
  assert.deepEqual(stale.calls.exit, [1])

  const failedStart = electorHarness({ onLeader: async () => { throw new Error('hydrate failed') } })
  await failedStart.elector.start()
  assert.equal(state.haState().role, 'fenced')
  assert.deepEqual(failedStart.calls.exit, [1])
})

test('standby and fenced instances answer 503 everywhere; HA only enables with a database', async () => {
  const state = loadTs('src/lib/ha-state.ts')
  const { haEnabled } = loadTs('src/lib/ha-leader.ts')
  assert.equal(haEnabled({ VYNCICD_HA: '1' }), false)
  assert.equal(haEnabled({ VYNCICD_HA: '1', VYNCICD_DATABASE_URL: 'postgres://x' }), true)
  assert.equal(haEnabled({ VYNCICD_DATABASE_URL: 'postgres://x' }), false)

  delete globalThis.__vyncicdHa
  assert.equal(state.haState().role, 'disabled')
  assert.equal(state.haUnavailable(), null)

  class FakeResponse {
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.headers = new Map(Object.entries(init.headers ?? {})) }
    static json(body, init) { return new FakeResponse(body, init) }
    static next() { return new FakeResponse(null, { status: 200 }) }
    static redirect() { return new FakeResponse(null, { status: 307 }) }
  }
  const { middleware } = loadTs('src/middleware.ts', {
    'next/server': { NextResponse: FakeResponse },
    jose: { jwtVerify: async () => { throw new Error('no session') } },
    '@/lib/server-secrets': { MissingSecretError: class extends Error {}, runnerTokenValid: () => false, sessionSecret: () => new Uint8Array(32) },
  })
  const request = pathname => ({ nextUrl: { pathname }, method: 'GET', headers: new Headers(), cookies: { get: () => undefined }, url: `http://x${pathname}` })

  state.setHaState({ role: 'standby', instanceId: 'node-b', leader: { instance: 'node-a' } })
  for (const p of ['/api/health', '/login', '/api/pipelines']) {
    const res = await middleware(request(p))
    assert.equal(res.status, 503, p)
    assert.equal(res.body.role, 'standby')
    assert.equal(res.body.leader.instance, 'node-a')
    assert.equal(res.headers.get('Retry-After'), '5')
  }
  state.setHaState({ role: 'fenced' })
  assert.equal((await middleware(request('/api/health'))).body.status, 'fenced')
  state.setHaState({ role: 'leader' })
  assert.equal((await middleware(request('/api/health'))).status, 200)
  delete globalThis.__vyncicdHa
})

// ── Kubernetes executor: cancel and files mode ───────────────────────────────

test('k8s files mode adds the collect sidecar, the input wait and a longer deadline', async () => {
  const k8s = await importFile('src', 'agent', 'k8s-executor.mjs')
  const base = { name: 'p', namespace: 'ns', labels: {}, secretName: 's', command: 'npm test', gitRef: 'abc', variables: {}, timeoutSeconds: 300 }
  const plain = k8s.buildPodManifest(base)
  assert.equal(plain.spec.containers.length, 1)
  assert.deepEqual(plain.spec.containers[0].command, ['sh', '-c', 'npm test'])

  const outputsOnly = k8s.buildPodManifest({ ...base, files: { inputs: false } })
  assert.deepEqual(outputsOnly.spec.containers.map(c => c.name), ['build', 'collect'])
  assert.deepEqual(outputsOnly.spec.containers[0].command, ['sh', '-c', 'npm test'])
  assert.equal(outputsOnly.spec.activeDeadlineSeconds, plain.spec.activeDeadlineSeconds)
  assert.deepEqual(outputsOnly.spec.volumes.find(v => v.name === 'ctl').emptyDir, { medium: 'Memory', sizeLimit: '1Mi' })
  assert.equal(outputsOnly.spec.containers[0].volumeMounts.find(m => m.name === 'ctl').readOnly, true, 'the build cannot fake readiness')
  const collect = outputsOnly.spec.containers[1]
  assert.equal(collect.securityContext.allowPrivilegeEscalation, false)
  assert.equal(collect.env, undefined, 'the sidecar never sees stage secrets')

  const withInputs = k8s.buildPodManifest({ ...base, files: { inputs: true } })
  const cmd = withInputs.spec.containers[0].command[2]
  assert.match(cmd, /while \[ ! -f \/vyncicd\/ready \]/)
  assert.ok(cmd.endsWith('\nnpm test'))
  assert.equal(withInputs.spec.activeDeadlineSeconds, plain.spec.activeDeadlineSeconds + k8s.INPUT_WAIT_SECONDS)
})

test('k8s cancel and file-copy kubectl commands are built without a shell around user data', async () => {
  const k8s = await importFile('src', 'agent', 'k8s-executor.mjs')
  assert.deepEqual(k8s.cancelPodArgs('pod-1'), ['delete', 'pod', 'pod-1', '--ignore-not-found', '--wait=false', '--grace-period=0', '--force'])
  assert.deepEqual(k8s.pushInputsArgs('pod-1'), ['exec', '-i', 'pod-1', '-c', 'collect', '--', 'tar', '-xzof', '-', '-C', '/workspace'])
  assert.deepEqual(k8s.markReadyArgs('pod-1'), ['exec', 'pod-1', '-c', 'collect', '--', 'touch', '/vyncicd/ready'])
  assert.deepEqual(k8s.listFilesArgs('pod-1').slice(0, 6), ['exec', 'pod-1', '-c', 'collect', '--', 'sh'])
  const pull = k8s.pullOutputsArgs('pod-1')
  assert.deepEqual(pull.slice(0, 7), ['exec', '-i', 'pod-1', '-c', 'collect', '--', 'sh'])
  assert.match(pull.at(-1), /tar -czf - -T \/vyncicd\/pull\.list/, 'paths are passed on stdin, not on the command line')
  assert.deepEqual(k8s.parseFileList('./dist/a.js\n./-rf\n./../etc/passwd\n/abs\n./a\\b\n.\n./junit.xml\n'), ['dist/a.js', 'junit.xml'])
  assert.equal(k8s.containerRunning({ status: { containerStatuses: [{ name: 'collect', state: { running: {} } }] } }, 'collect'), true)
  assert.equal(k8s.containerRunning({ status: {} }, 'collect'), false)
})

test('k8s cancellation watcher aborts kubectl calls and deletes the pod once', async () => {
  const k8s = await importFile('src', 'agent', 'k8s-executor.mjs')
  let cancelled = false
  const deleted = []
  const lines = []
  const watch = k8s.watchCancellation({
    podName: 'pod-1', pollMs: 60_000, onLines: l => lines.push(...l),
    shouldCancel: async () => cancelled, deletePod: async () => deleted.push('pod-1'),
  })
  await watch.check()
  assert.equal(watch.isCancelled(), false)
  assert.equal(watch.signal.aborted, false)
  cancelled = true
  await watch.check()
  await watch.check()
  assert.equal(watch.isCancelled(), true)
  assert.equal(watch.signal.aborted, true)
  assert.deepEqual(deleted, ['pod-1'])
  assert.match(lines[0], /cancelled/)
  watch.stop()

  const flaky = k8s.watchCancellation({ podName: 'p', pollMs: 60_000, onLines: () => {}, shouldCancel: async () => { throw new Error('api down') }, deletePod: async () => {} })
  await flaky.check()
  assert.equal(flaky.isCancelled(), false, 'API errors do not cancel the stage')
  flaky.stop()
})

test('k8s outputs: artifacts, junit and cache paths are collected; untrusted runs never collect cache', async () => {
  const files = await importFile('src', 'agent', 'k8s-files.mjs')
  const stage = { name: 'build', artifacts: { paths: ['dist'] }, reports: { junit: 'reports/*.xml' }, cache: { key: 'npm', paths: ['node_modules', 'dist'] } }
  assert.deepEqual(files.k8sOutputPatterns(stage, {}), ['dist', 'reports/*.xml', 'node_modules'])
  assert.deepEqual(files.k8sOutputPatterns(stage, { untrusted: true }), ['dist', 'reports/*.xml'])

  const ws = await importFile('src', 'agent', 'workspace-files.mjs')
  const list = ['dist/a.js', 'dist/sub/b.js', 'reports/unit.xml', 'reports/x/deep.xml', 'src/app.ts', 'package-lock.json']
  assert.deepEqual(ws.matchFileList(list, ['dist', 'reports/*.xml', '../etc', '/abs', 'missing']), ['dist', 'reports/unit.xml'])
  assert.deepEqual(ws.hashFilesPatterns(`deps-{{ hashFiles('package-lock.json', "**/yarn.lock") }}-{{hashFiles('x')}}`), ['package-lock.json', '**/yarn.lock', 'x'])

  const sched = await importFile('src', 'agent', 'stage-scheduler.mjs')
  const run = { stages: [{ name: 'a', status: 'success' }, { name: 'b', status: 'running' }, { name: 'c', status: 'pending' }] }
  assert.deepEqual(sched.stagesToRestore(run, 'c', new Set()), ['a'])
  assert.deepEqual(sched.stagesToRestore(run, 'c', new Set(), { executedElsewhere: new Set(['b']) }), ['a', 'b'])
  assert.deepEqual(sched.stagesToRestore(run, 'c', new Set(['a']), { executedElsewhere: new Set(['b']) }), ['b'])
})

test('k8s files mode restores the cache using hashFiles inputs pulled from the pod and collects outputs', async () => {
  const files = await importFile('src', 'agent', 'k8s-files.mjs')
  const ws = await importFile('src', 'agent', 'workspace-files.mjs')
  const cacheDir = path.join(scratch, 'cache')
  const tmpDir = path.join(scratch, 'tmp')
  fs.mkdirSync(cacheDir, { recursive: true })
  const run = { id: 'r1', pipelineId: 'p1', branch: 'main' }
  const stage = { name: 'build', cache: { key: "npm-{{hashFiles('package-lock.json')}}", paths: ['node_modules'] }, artifacts: { paths: ['dist'] } }

  // Seed a cache entry for the key the pod's lock file resolves to.
  const keySrc = path.join(scratch, 'keysrc')
  fs.mkdirSync(path.join(keySrc, 'node_modules'), { recursive: true })
  fs.writeFileSync(path.join(keySrc, 'package-lock.json'), '{"lock":1}')
  fs.writeFileSync(path.join(keySrc, 'node_modules', 'dep.js'), 'cached')
  const key = ws.resolveCacheKey(stage.cache.key, keySrc)
  assert.match(key, /^npm-[0-9a-f]{16}$/)
  const id = ws.cacheEntryId(run, key)
  await ws.createTarball(keySrc, ['node_modules'], path.join(cacheDir, `${id}.tgz`))

  const calls = []
  const pod = {
    async list() { calls.push(['list']); return ['package-lock.json', 'dist/app.js', 'src/index.js'] },
    async push(dir) { calls.push(['push', fs.readFileSync(path.join(dir, 'node_modules', 'dep.js'), 'utf8')]); return true },
    async pull(paths, dir) {
      calls.push(['pull', paths])
      for (const p of paths) {
        const src = path.join(keySrc, p)
        const dest = path.join(dir, p)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        if (fs.existsSync(src)) fs.copyFileSync(src, dest)
        else fs.mkdirSync(dest, { recursive: true }) && fs.writeFileSync(path.join(dest, 'app.js'), 'built')
      }
      return paths.length
    },
  }
  const lines = []
  const out = await files.runK8sStageWithFiles({
    run, stage, deps: [], api: null, cacheDir, tmpDir, onLines: l => lines.push(...l), maxBytes: 1 << 20,
    execute: async ({ files: f }) => {
      assert.equal(f.inputs, true)
      await f.prepare(pod)
      await f.collect(pod, 0)
      return { exitCode: 0 }
    },
  })
  assert.equal(out.cacheState.hit, true)
  assert.equal(out.cacheState.key, key)
  assert.deepEqual(calls[1], ['pull', ['package-lock.json']], 'hashFiles inputs come from the pod')
  assert.deepEqual(calls[2], ['push', 'cached'], 'the cache hit is pushed into the pod')
  assert.deepEqual(calls.at(-1), ['pull', ['dist']])
  assert.equal(fs.readFileSync(path.join(out.filesDir, 'dist', 'app.js'), 'utf8'), 'built')
  assert.ok(lines.some(l => /\[cache\] restored/.test(l)))
  out.cleanup()
  assert.equal(fs.existsSync(out.filesDir), false)

  let called = 0
  const none = await files.runK8sStageWithFiles({ run, stage: { name: 'x' }, tmpDir, onLines: () => {}, execute: async extra => { called++; assert.deepEqual(extra, {}); return { exitCode: 0 } } })
  assert.equal(called, 1)
  assert.equal(none.filesDir, null)
})

// ── Load test script ─────────────────────────────────────────────────────────

test('load test computes percentiles, error breakdowns and validates options', async () => {
  const lt = await importFile('ops', 'loadtest', 'loadtest.mjs')
  const sorted = Array.from({ length: 100 }, (_, i) => i + 1)
  assert.equal(lt.percentile(sorted, 50), 50)
  assert.equal(lt.percentile(sorted, 95), 95)
  assert.equal(lt.percentile(sorted, 99), 99)
  assert.equal(lt.percentile([], 50), null)
  const summary = lt.summarize([{ ok: true, ms: 10 }, { ok: true, ms: 30 }, { ok: false, ms: 5, error: 'HTTP 503' }, { ok: false, ms: 1, error: 'HTTP 503' }])
  assert.deepEqual({ requests: summary.requests, errors: summary.errors, p50: summary.p50, max: summary.max, breakdown: summary.errorBreakdown },
    { requests: 4, errors: 2, p50: 10, max: 30, breakdown: { 'HTTP 503': 2 } })

  assert.deepEqual(lt.parseArgs(['--url', 'http://h:1/'], {}).targets, ['health', 'login'])
  assert.deepEqual(lt.parseArgs(['--cookie', 'vyncicd_session=x'], {}).targets, ['health', 'login', 'api'])
  assert.throws(() => lt.parseArgs(['--target', 'api'], {}), /needs --cookie/)
  assert.throws(() => lt.parseArgs(['--concurrency', '0'], {}), /positive integer/)
  assert.throws(() => lt.parseArgs(['--url', 'ftp://x'], {}), /http/)

  const report = await lt.runLoadTest({ ...lt.parseArgs(['--requests', '6', '--concurrency', '2'], {}) },
    { send: async (_opts, target) => ({ target: target.name, ok: target.name === 'health', error: target.name === 'health' ? undefined : 'HTTP 500', ms: 1 }) })
  assert.equal(report.total.requests, 6)
  assert.equal(report.targets.health.errors, 0)
  assert.equal(report.targets.login.errors, 3)
  assert.match(lt.formatReport(report), /p95/)
})
