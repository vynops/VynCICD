import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, after } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = path.join(root, '.test-scratch-supply-chain')
fs.mkdirSync(scratch, { recursive: true })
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

const supply = loadTs('src/lib/supply-chain.ts')
const policy = loadTs('src/lib/policy.ts')
const spec = loadTs('src/lib/pipeline-spec.ts')
const agent = await import(pathToFileURL(path.join(root, 'src', 'agent', 'supply-chain.mjs')).href)

const DIGEST = 'sha256:' + 'a'.repeat(64)
const IMG = `registry.example.com/acme/app@${DIGEST}`

const baseRun = {
  id: 'run-1', pipelineId: 'p1', pipelineName: 'App', repoFullName: 'acme/app', branch: 'main', commit: 'c'.repeat(40),
  commitMessage: '', author: 'dev', authorEmail: '', trigger: 'push', status: 'running', startedAt: '2026-01-05T10:00:00.000Z',
  cloneUrl: 'https://user:token@git.example.com/acme/app.git', stages: [],
}

function input(overrides = {}) {
  return {
    run: { id: 'run-1', pipelineId: 'p1', pipelineName: 'App', repoFullName: 'acme/app', branch: 'main', commit: 'c'.repeat(40), trigger: 'push', untrusted: false },
    stage: { name: 'deploy', type: 'deploy', deployTool: 'kubectl' },
    environment: { name: 'prod', protected: true, requiresApproval: false, requireSignedImages: false, requireProvenance: false },
    pipeline: null,
    images: [{ image: IMG, registry: 'registry.example.com', digest: DIGEST, recorded: true, signed: true, provenance: true, sbom: true, keyIds: ['k'] }],
    scans: { scans: 1, critical: 0, high: 0, medium: 1, low: 0, highest: 'medium' },
    trigger: 'push', user: 'dev', approval: null,
    time: '2026-01-05T10:00:00.000Z', // Monday
    timezone: 'UTC',
    ...overrides,
  }
}

// ── Provenance ────────────────────────────────────────────────────────────────

test('SLSA provenance names the VynCICD builder, run, source commit and strips clone credentials', () => {
  const p = supply.buildProvenance({
    run: baseRun, stage: { name: 'build', type: 'build', startedAt: '2026-01-05T10:01:00.000Z' },
    publicUrl: 'https://ci.example.com/', runnerId: 'runner-7', finishedOn: '2026-01-05T10:05:00.000Z',
  })
  assert.equal(p.runDetails.builder.id, 'https://ci.example.com')
  assert.equal(p.runDetails.metadata.invocationId, 'https://ci.example.com/runs/run-1')
  assert.equal(p.runDetails.metadata.startedOn, '2026-01-05T10:01:00.000Z')
  assert.equal(p.runDetails.metadata.finishedOn, '2026-01-05T10:05:00.000Z')
  assert.equal(p.buildDefinition.buildType, supply.BUILD_TYPE)
  assert.deepEqual(p.buildDefinition.externalParameters.pipeline, { id: 'p1', name: 'App' })
  assert.equal(p.buildDefinition.externalParameters.trigger, 'push')
  assert.equal(p.buildDefinition.internalParameters.runId, 'run-1')
  assert.equal(p.buildDefinition.internalParameters.runner, 'runner-7')
  const dep = p.buildDefinition.resolvedDependencies[0]
  assert.equal(dep.uri, 'git+https://git.example.com/acme/app.git@refs/heads/main')
  assert.deepEqual(dep.digest, { gitCommit: 'c'.repeat(40) })
  assert.doesNotMatch(JSON.stringify(p), /token/)
})

// ── Built-in rules ────────────────────────────────────────────────────────────

test('policy rules allow a compliant deploy and list every deny reason otherwise', () => {
  const rules = { requireSignedImages: true, requireProvenance: true, requireSbom: true, maxSeverity: 'medium', allowedRegistries: ['registry.example.com'], allowedBranches: ['main', 'release/*'] }
  assert.deepEqual(policy.evaluateRules(rules, input()), [])

  const bad = input({
    run: { ...input().run, branch: 'feature/x' },
    images: [{ image: `docker.io/evil/app@${DIGEST}`, registry: 'docker.io', digest: DIGEST, recorded: false, signed: false, provenance: false, sbom: false, keyIds: [] }],
    scans: { scans: 2, critical: 1, high: 0, medium: 0, low: 0, highest: 'critical' },
  })
  const reasons = policy.evaluateRules(rules, bad)
  assert.equal(reasons.length, 6, reasons.join('\n'))
  assert.ok(reasons.some(r => /no signature/.test(r)))
  assert.ok(reasons.some(r => /no provenance attestation/.test(r)))
  assert.ok(reasons.some(r => /no SBOM/.test(r)))
  assert.ok(reasons.some(r => /critical findings/.test(r)))
  assert.ok(reasons.some(r => /not from an allowed registry/.test(r)))
  assert.ok(reasons.some(r => /Branch "feature\/x" may not deploy/.test(r)))
})

test('signature rules deny when no image digest is known and maxSeverity denies without scans', () => {
  const reasons = policy.evaluateRules({ requireSignedImages: true, maxSeverity: 'high' },
    input({ images: [{ image: 'nginx:latest', registry: 'docker.io', recorded: false, signed: false, provenance: false, sbom: false, keyIds: [] }], scans: { scans: 0, critical: 0, high: 0, medium: 0, low: 0, highest: 'none' } }))
  assert.equal(reasons.length, 2)
  assert.match(reasons[0], /no image digests are known/)
  assert.match(reasons[1], /no security scan exists/)
  assert.deepEqual(policy.evaluateRules({ maxSeverity: 'none' }, input({ scans: { scans: 1, critical: 0, high: 0, medium: 0, low: 0, highest: 'none' } })), [])
})

test('deploy windows use the settings timezone and wrap past midnight', () => {
  const parsed = policy.parseWindowsText('mon-fri 09:00-17:00\nsat,sun 22:00-02:00')
  assert.deepEqual(parsed.value[0].days, ['mon', 'tue', 'wed', 'thu', 'fri'])
  assert.deepEqual(parsed.value[1], { days: ['sun', 'sat'], start: '22:00', end: '02:00' })
  assert.match(policy.parseWindowsText('weekdays 9-5').error, /Invalid deploy window/)
  assert.deepEqual(policy.parseWindowsText('fri-mon 10:00-11:00').value[0].days, ['sun', 'mon', 'fri', 'sat'])

  const office = parsed.value.slice(0, 1)
  assert.equal(policy.inDeployWindow(office, new Date('2026-01-05T10:00:00Z'), 'UTC'), true)  // Mon 10:00
  assert.equal(policy.inDeployWindow(office, new Date('2026-01-05T17:00:00Z'), 'UTC'), false) // end is exclusive
  // 10:00 UTC on Monday is 05:00 in New York: outside the window there.
  assert.equal(policy.inDeployWindow(office, new Date('2026-01-05T10:00:00Z'), 'America/New_York'), false)
  const night = parsed.value.slice(1)
  assert.equal(policy.inDeployWindow(night, new Date('2026-01-04T01:00:00Z'), 'UTC'), true)  // Sun 01:00 (from Sat 22:00)
  assert.equal(policy.inDeployWindow(night, new Date('2026-01-05T01:00:00Z'), 'UTC'), true)  // Mon 01:00 (from Sun 22:00)
  assert.equal(policy.inDeployWindow(night, new Date('2026-01-06T01:00:00Z'), 'UTC'), false) // Tue 01:00

  const reasons = policy.evaluateRules({ deployWindows: office }, input({ time: '2026-01-10T10:00:00.000Z' })) // Saturday
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /Outside the deploy windows of "prod" \(mon,tue,wed,thu,fri 09:00-17:00, UTC\)/)
})

test('admin policy validation rejects bad input and normalises OPA settings', () => {
  assert.match(policy.validatePolicyConfig({ environments: { prod: { maxSeverity: 'extreme' } } }).error, /maxSeverity/)
  assert.match(policy.validatePolicyConfig({ environments: { prod: { deployWindows: [{ days: ['mon'], start: '9', end: '17:00' }] } } }).error, /HH:MM/)
  assert.match(policy.validatePolicyConfig({ opa: { url: 'http://u:p@opa:8181' } }).error, /credentials/)
  assert.match(policy.validatePolicyConfig({ opa: { url: 'file:///etc/passwd' } }).error, /http or https/)
  const ok = policy.validatePolicyConfig({ environments: { prod: { requireSignedImages: true, allowedBranches: 'main, release/*' }, dev: {} }, opa: { url: 'http://opa:8181/' } })
  assert.deepEqual(ok.value, {
    environments: { prod: { requireSignedImages: true, allowedBranches: ['main', 'release/*'] } },
    opa: { url: 'http://opa:8181', packagePath: 'vyncicd/deploy', timeoutMs: 3000 },
  })
})

// ── OPA client ────────────────────────────────────────────────────────────────

test('OPA client posts the input document and fails closed', async () => {
  const opa = { url: 'http://opa:8181', packagePath: 'vyncicd.deploy', timeoutMs: 100 }
  const calls = []
  const reply = body => async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => body } }

  assert.deepEqual(await policy.queryOpa(opa, input(), reply({ result: { allow: true, deny: [] } }), 'tok'), { allow: true, reasons: [] })
  assert.equal(calls[0].url, 'http://opa:8181/v1/data/vyncicd/deploy')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok')
  assert.equal(JSON.parse(calls[0].init.body).input.run.id, 'run-1')

  assert.deepEqual(await policy.queryOpa(opa, input(), reply({ result: { allow: true, deny: ['prod is frozen'] } })),
    { allow: false, reasons: ['OPA: prod is frozen'] })
  assert.equal((await policy.queryOpa(opa, input(), reply({ result: true }))).allow, true)
  assert.match((await policy.queryOpa(opa, input(), reply({}))).reasons[0], /not defined/)
  assert.match((await policy.queryOpa(opa, input(), reply({ result: { allow: false } }))).reasons[0], /did not allow/)
  assert.match((await policy.queryOpa(opa, input(), async () => ({ ok: false, status: 500, json: async () => ({}) }))).reasons[0], /HTTP 500/)
  assert.match((await policy.queryOpa(opa, input(), async () => { throw new Error('ECONNREFUSED') })).reasons[0], /ECONNREFUSED.*fail closed/)

  const hanging = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
  const timedOut = await policy.queryOpa(opa, input(), hanging)
  assert.equal(timedOut.allow, false)
  assert.match(timedOut.reasons[0], /timed out after 100 ms/)
})

// ── Server-side stage gate ────────────────────────────────────────────────────

function stageHarness({ config, branch = 'main', environments = [{ id: 'e1', name: 'prod', protected: false, requiresApproval: false, approvers: [] }], records = [], fetchImpl }) {
  const state = {
    runs: [{ ...baseRun, branch, stages: [
      { name: 'build', type: 'build', status: 'success', logs: [], retries: 0 },
      { name: 'deploy', type: 'deploy', environment: 'prod', status: 'pending', logs: [], retries: 0, manifest: `image: ${IMG}` },
    ] }],
    audits: [],
  }
  if (fetchImpl) globalThis.fetch = fetchImpl
  const mocks = {
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/audit-store': { recordAuditBestEffort: (...args) => state.audits.push(args) },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({ timezone: 'UTC' }) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
    '@/lib/policy-store': { loadPolicyConfig: () => config },
    '@/lib/supply-chain-store': { loadSupplyChainRecords: () => records },
    '@/lib/data-store': {
      loadRuns: () => state.runs,
      loadEnvironments: () => environments,
      loadPipelines: () => [],
      loadDeployments: () => [],
      loadScans: () => [],
      savePipelines() {},
      addDeployment: () => ({ id: 'd1' }),
      updateDeployment() {},
      updateRun: (id, patch) => {
        const idx = state.runs.findIndex(r => r.id === id)
        state.runs[idx] = { ...state.runs[idx], ...patch }
        return state.runs[idx]
      },
    },
  }
  const route = loadTs('src/app/api/runs/[id]/stage/route.ts', mocks)
  const report = (stage, status) => route.POST({ headers: new Headers({ 'x-runner-token': 'runner' }), json: async () => ({ stage, status }) },
    { params: Promise.resolve({ id: 'run-1' }) })
  return { state, report, run: () => state.runs[0] }
}

test('stage route denies a deploy that violates policy with 409 policy_denied, fails the stage and audits it', async () => {
  const h = stageHarness({ config: { environments: { prod: { allowedBranches: ['release/*'], requireSignedImages: true } } } })
  const res = await h.report('deploy', 'running')
  assert.equal(res.status, 409)
  const body = await res.json()
  assert.equal(body.code, 'policy_denied')
  assert.equal(body.reasons.length, 2)
  assert.ok(body.reasons.some(r => /Branch "main" may not deploy to "prod"/.test(r)))
  assert.ok(body.reasons.some(r => /has no signature/.test(r)))
  const stage = h.run().stages[1]
  assert.equal(stage.status, 'failed')
  assert.ok(stage.logs.some(l => /\[policy\] - Branch "main"/.test(l)))
  assert.equal(h.run().status, 'failed')
  const audit = h.state.audits.find(a => a[1] === 'policy.decision')
  assert.equal(audit[2], 'denied')
  assert.match(audit[3], /environment=prod;sources=rules;reasons=/)
})

test('stage route lets a compliant deploy start and audits the allow decision', async () => {
  const records = [{ id: 'r1', image: IMG, repository: 'registry.example.com/acme/app', digest: DIGEST, runId: 'run-1', stage: 'build', signed: true, provenance: true, createdAt: '' }]
  const h = stageHarness({ config: { environments: { prod: { allowedBranches: ['main'], requireSignedImages: true } } }, records })
  const res = await h.report('deploy', 'running')
  assert.equal(res.status, 200)
  assert.equal(h.run().stages[1].status, 'running')
  assert.equal(h.state.audits.find(a => a[1] === 'policy.decision')[2], 'allowed')
})

test('stage route asks OPA and fails closed when it is unreachable; no policy means no decision', async () => {
  const original = globalThis.fetch
  try {
    const h = stageHarness({ config: { environments: {}, opa: { url: 'http://opa:8181', packagePath: 'vyncicd/deploy', timeoutMs: 200 } }, fetchImpl: async () => { throw new Error('connect ECONNREFUSED') } })
    const res = await h.report('deploy', 'running')
    assert.equal(res.status, 409)
    const body = await res.json()
    assert.equal(body.code, 'policy_denied')
    assert.match(body.reasons[0], /OPA policy check failed: connect ECONNREFUSED/)
    assert.match(h.state.audits.find(a => a[1] === 'policy.decision')[3], /sources=rules,opa/)
  } finally {
    globalThis.fetch = original
  }
  const free = stageHarness({ config: { environments: {} } })
  assert.equal((await free.report('deploy', 'running')).status, 200)
  assert.equal(free.state.audits.some(a => a[1] === 'policy.decision'), false)
})

// ── Runner commands, untrusted runs and verify-before-deploy ─────────────────

test('cosign commands sign, attest and verify by digest with the vault key', () => {
  assert.deepEqual(agent.signArgs(IMG, {}), ['sign', '--yes', '--key', 'env://COSIGN_KEY', '--tlog-upload=false', IMG])
  assert.deepEqual(agent.attestArgs(IMG, '/w/p.json', { tlog: true }), ['attest', '--yes', '--key', 'env://COSIGN_KEY', '--type', 'slsaprovenance1', '--predicate', '/w/p.json', IMG])
  assert.deepEqual(agent.verifyArgs(IMG, '/k.pub', { allowInsecureRegistry: true }), ['verify', '--key', '/k.pub', '--insecure-ignore-tlog=true', '--allow-insecure-registry', IMG])
  assert.deepEqual(agent.verifyAttestationArgs(IMG, '/k.pub', { tlog: true }), ['verify-attestation', '--key', '/k.pub', '--type', 'slsaprovenance1', IMG])
  assert.deepEqual(agent.sbomArgs(IMG, 'cyclonedx-json', '/w/s.json'), [IMG, '-o', 'cyclonedx-json=/w/s.json'])
  assert.deepEqual(agent.withoutSigningSecrets({ COSIGN_KEY: 'k', COSIGN_PASSWORD: 'p', OTHER: 'x' }), { OTHER: 'x' })
  assert.deepEqual(agent.pinRefs([`localhost:5050/acme/app@${DIGEST}`], { K8S_IMAGE: 'cicd-registry:5000/acme/app:abc' }),
    [`localhost:5050/acme/app@${DIGEST}`, `cicd-registry:5000/acme/app@${DIGEST}`])
})

test('fork runs never sign or attest; missing tools fail the stage clearly', async () => {
  const stage = { name: 'build', type: 'build', sbom: true, sign: true, provenance: true }
  assert.deepEqual(agent.supplyChainPlan({ untrusted: true }, stage), { sbom: 'spdx-json', sign: false, provenance: false, skippedForUntrusted: true })
  assert.deepEqual(agent.supplyChainPlan({}, stage), { sbom: 'spdx-json', sign: true, provenance: true, skippedForUntrusted: false })
  assert.match(supply.validateRecordReports({ images: [{ image: IMG, signed: true }] }, true).error, /cannot sign/)
  assert.equal(supply.validateRecordReports({ images: [{ image: IMG, signed: true, keyId: 'k' }] }, false).value[0].keyId, 'k')
  assert.match(supply.validateRecordReports({ images: [{ image: 'app:latest' }] }, false).error, /sha256/)

  // An untrusted run with only sign/provenance does nothing besides the notice, and never calls cosign.
  const calls = []
  const lines = []
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: '' } }
  const out = await agent.runSupplyChain({ run: { id: 'r', untrusted: true }, stage: { name: 'build', type: 'build', sign: true, provenance: true }, env: { COSIGN_KEY: 'k' }, workDir: scratch, tmpDir: scratch, onLines: l => lines.push(...l), apiFetch: async () => { throw new Error('no api') }, exec })
  assert.deepEqual(out, [])
  assert.deepEqual(calls, [])
  assert.match(lines[0], /fork pull request run/)

  const enoent = async () => { const e = new Error('spawn syft ENOENT'); e.code = 'ENOENT'; throw e }
  await assert.rejects(agent.requireTool('syft', enoent), /syft is required by this stage but was not found on the runner/)
  await assert.rejects(agent.runSupplyChain({ run: { id: 'r' }, stage: { name: 'build', type: 'build', sign: true }, env: {}, workDir: scratch, tmpDir: scratch, onLines() {}, apiFetch: async () => ({}), exec: async () => ({ stdout: '' }) }),
    /vault variable COSIGN_KEY/)
})

test('verify-before-deploy fails closed and verifies every digest with the environment key', async () => {
  const target = { environment: 'prod', supplyChain: { requireSignedImages: true, requireProvenance: true, publicKey: '' } }
  const base = { run: { id: 'run-1' }, stage: { name: 'deploy' }, onLines() {}, tmpDir: scratch, env: {} }
  assert.deepEqual(await agent.verifyBeforeDeploy({ ...base, target: { environment: 'dev', supplyChain: {} }, apiFetch: async () => { throw new Error('unused') } }),
    { ok: true, images: [], required: false })
  await assert.rejects(agent.verifyBeforeDeploy({ ...base, target, apiFetch: async () => ({ images: [IMG] }) }), /no cosign public key/)
  const keyed = { ...target, supplyChain: { ...target.supplyChain, publicKey: '-----BEGIN PUBLIC KEY-----' } }
  await assert.rejects(agent.verifyBeforeDeploy({ ...base, target: keyed, apiFetch: async () => ({ images: [] }) }), /no image digests are known/)

  const calls = []
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'verify-attestation') { const e = new Error('fail'); e.stderr = 'no matching attestations'; throw e }
    return { stdout: '' }
  }
  await assert.rejects(agent.verifyBeforeDeploy({ ...base, target: keyed, apiFetch: async () => ({ images: [IMG] }), exec }),
    /cosign verify-attestation .* failed: no matching attestations/)
  assert.deepEqual(calls.map(c => c[1]), ['version', 'verify', 'verify-attestation'])
  assert.equal(calls[1].at(-1), IMG)
  assert.equal(fs.existsSync(path.join(scratch, 'verify-deploy')), false, 'the key file is removed')

  const secrets = { COSIGN_PUBLIC_KEY: 'pem' }
  const ok = await agent.verifyBeforeDeploy({ ...base, target, secrets, apiFetch: async () => ({ images: [IMG] }), exec: async () => ({ stdout: '' }) })
  assert.deepEqual(ok, { ok: true, images: [IMG], required: true })
})

// ── Pipeline YAML ─────────────────────────────────────────────────────────────

test('pipeline YAML accepts supply-chain options on build stages only', () => {
  const okYaml = 'stages:\n  - name: build\n    type: build\n    run: make image\n    sbom: cyclonedx\n    sign: true\n    provenance: true\n    images:\n      - ${IMAGE}\n'
  const ok = spec.parsePipelineYaml(okYaml)
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.equal(ok.stages[0].sbom, 'cyclonedx')
  assert.equal(ok.stages[0].sign, true)
  assert.deepEqual(ok.stages[0].images, ['${IMAGE}'])

  const bad = spec.parsePipelineYaml('stages:\n  - name: test\n    type: test\n    run: npm test\n    sbom: true\n')
  assert.equal(bad.ok, false)
  assert.match(JSON.stringify(bad.errors), /only valid on build stages/)
})
