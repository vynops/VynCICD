import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { NextResponse } = require('next/server')
const root = fileURLToPath(new URL('..', import.meta.url))

function loadRoute(relativePath, mocks) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('@/')) return loadRoute(`${path.join('src', name.slice(2))}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

const SHA = 'a'.repeat(40)
const OLD_SHA = 'b'.repeat(40)
const DIGEST = `reg:5000/acme/app@sha256:${'1'.repeat(64)}`
const OLD_DIGEST = `reg:5000/acme/app@sha256:${'2'.repeat(64)}`
const helmStage = env => ({
  name: `deploy-${env}`, type: 'deploy', environment: env, deployTool: 'helm',
  chart: 'charts/app', release: 'app-{{env}}', namespace: 'app', valuesFiles: ['values-{{env}}.yaml'],
  set: { 'image.repository': '${VYNCICD_IMAGE_REPOSITORY}', 'image.digest': '${VYNCICD_IMAGE_DIGEST}' },
})

function fixture() {
  const state = {
    user: { id: 'u1', email: 'dev@example.com', name: 'Dev', role: 'editor' },
    audits: [],
    clusters: [{ id: 'c1', name: 'k3d', kubeconfigPath: '/k/kc.yaml', lastCheck: { ok: true } }],
    envs: [
      { id: 'e1', name: 'dev', type: 'development', clusterName: 'k3d', protected: false, requiresApproval: false, approvers: [], promotesTo: 'staging', createdAt: '' },
      { id: 'e2', name: 'staging', type: 'staging', clusterName: 'k3d', protected: false, requiresApproval: false, approvers: [], promotesTo: 'prod', createdAt: '' },
      { id: 'e3', name: 'prod', type: 'production', clusterName: 'k3d', protected: true, requiresApproval: true, approvers: ['Lead@example.com'], createdAt: '' },
    ],
    pipelines: [{
      id: 'p1', name: 'app', repoId: 'repo1', repoFullName: 'acme/app', branch: 'main', triggerOn: ['push'], enabled: true,
      environments: ['dev', 'staging', 'prod'], createdAt: '', updatedAt: '',
      stages: [{ name: 'build', type: 'build', run: 'make' }, helmStage('dev'), helmStage('staging'), helmStage('prod')],
    }],
    repos: [{ id: 'repo1', fullName: 'acme/app', provider: 'github', cloneUrl: 'https://github.com/acme/app.git', defaultBranch: 'main' }],
    runs: [{ id: 'r1', pipelineId: 'p1', pipelineName: 'app', repoFullName: 'acme/app', branch: 'main', commit: SHA.slice(0, 7), commitSha: SHA, status: 'success', stages: [], startedAt: '' }],
    deployments: [{
      id: 'd-dev', runId: 'r1', pipelineId: 'p1', pipelineName: 'app', repoFullName: 'acme/app', environment: 'dev', stage: 'deploy-dev',
      version: SHA.slice(0, 7), commit: SHA, author: 'Dev', status: 'healthy', healthGatePassed: true, rolledBack: false,
      deployedAt: '2026-01-02T00:00:00Z', image: DIGEST, images: ['reg:5000/acme/app:aaaaaaa'], imageDigests: [DIGEST], deployTool: 'helm',
      definition: { ...helmStage('dev') },
    }],
  }
  let n = 0
  const dataStore = {
    loadClusters: () => state.clusters,
    loadEnvironments: () => state.envs,
    loadPipelines: () => state.pipelines,
    savePipelines: p => { state.pipelines = p },
    loadRepos: () => state.repos,
    loadRuns: () => state.runs,
    loadDeployments: () => state.deployments,
    addRun: run => { const r = { ...run, id: `new-${++n}` }; state.runs.unshift(r); return r },
    updateRun: (id, patch) => { const r = state.runs.find(x => x.id === id); if (!r) return null; Object.assign(r, patch); return r },
    addDeployment: d => { const dep = { ...d, id: `dep-${++n}` }; state.deployments.unshift(dep); return dep },
    updateDeployment: (id, patch) => { const d = state.deployments.find(x => x.id === id); if (!d) return null; Object.assign(d, patch); return d },
  }
  const mocks = {
    '@/lib/data-store': dataStore,
    '@/lib/auth': {
      requireRole: async (_req, min) => {
        const rank = { viewer: 0, editor: 1, admin: 2 }
        return rank[state.user.role] >= rank[min] ? state.user : NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      },
    },
    '@/lib/audit-store': { recordAuditBestEffort: (...args) => state.audits.push(args.slice(0, 4)) },
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
  }
  return { state, mocks }
}

const post = (route, id, body) => route.POST(
  new Request(`http://localhost/api/deployments/${id}/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  { params: Promise.resolve({ id }) },
)

test('promote pins the source commit and image digest and uses the target environment deploy stage', async () => {
  const { state, mocks } = fixture()
  const route = loadRoute('src/app/api/deployments/[id]/promote/route.ts', mocks)
  const res = await post(route, 'd-dev', {})
  assert.equal(res.status, 201)
  const body = await res.json()
  assert.equal(body.environment, 'staging')
  assert.equal(body.status, 'pending')
  const run = state.runs.find(r => r.id === body.runId)
  assert.equal(run.trigger, 'promotion')
  assert.equal(run.commitSha, SHA)
  assert.equal(run.executionMode, 'native')
  assert.equal(run.environment, 'staging')
  assert.equal(run.stages.length, 1)
  assert.deepEqual(
    { name: run.stages[0].name, environment: run.stages[0].environment, tool: run.stages[0].deployTool, values: run.stages[0].valuesFiles },
    { name: 'deploy-staging', environment: 'staging', tool: 'helm', values: ['values-{{env}}.yaml'] },
  )
  assert.deepEqual(run.promotion.imageDigests, [DIGEST])
  assert.equal(run.promotion.sourceDeploymentId, 'd-dev')
  assert.deepEqual(state.audits.at(-1).slice(1, 3), ['deployment.promote', 'succeeded'])

  const again = await post(route, 'd-dev', {})
  assert.equal(again.status, 409, 'a second promotion to the same environment waits for the first')
})

test('promote rejects viewers, invalid targets and deployments without a recorded image', async () => {
  const { state, mocks } = fixture()
  const route = loadRoute('src/app/api/deployments/[id]/promote/route.ts', mocks)

  state.user = { ...state.user, role: 'viewer' }
  assert.equal((await post(route, 'd-dev', {})).status, 403)
  assert.deepEqual(state.audits.at(-1).slice(1, 3), ['deployment.promote', 'denied'])
  state.user = { ...state.user, role: 'editor' }

  assert.equal((await post(route, 'd-dev', { environment: 'prod' })).status, 400, 'cannot skip staging')
  assert.equal((await post(route, 'd-dev', { environment: 'nope' })).status, 400)
  assert.equal((await post(route, 'd-dev', { environment: 'dev' })).status, 400)
  assert.equal((await post(route, 'd-dev', { environment: 7 })).status, 400)
  assert.equal((await post(route, 'missing', {})).status, 404)

  state.envs[0] = { ...state.envs[0], promotesTo: undefined }
  assert.equal((await post(route, 'd-dev', {})).status, 400, 'no promotion order configured')
  state.envs[0] = { ...state.envs[0], promotesTo: 'staging' }

  state.clusters[0].lastCheck = { ok: false }
  assert.equal((await post(route, 'd-dev', {})).status, 400, 'target environment must be deployable')
  state.clusters[0].lastCheck = { ok: true }

  state.deployments[0] = { ...state.deployments[0], image: undefined, images: [], imageDigests: [] }
  assert.equal((await post(route, 'd-dev', {})).status, 409)
  assert.equal(state.runs.length, 1, 'no run was created by any rejected request')
  assert.ok(state.audits.every(a => a[1] === 'deployment.promote' && a[2] !== 'succeeded'))
})

test('promotion into a gated environment parks for approval before anything runs', async () => {
  const { state, mocks } = fixture()
  state.deployments.unshift({ ...state.deployments[0], id: 'd-stg', environment: 'staging', stage: 'deploy-staging', deployedAt: '2026-01-03T00:00:00Z' })
  const route = loadRoute('src/app/api/deployments/[id]/promote/route.ts', mocks)
  const res = await post(route, 'd-stg', {})
  assert.equal(res.status, 201)
  const { runId } = await res.json()
  const run = state.runs.find(r => r.id === runId)
  assert.equal(run.status, 'awaiting_approval')
  assert.equal(run.stages[0].environment, 'prod')
  assert.equal(run.stages[0].approval.status, 'pending')
  assert.deepEqual(run.stages[0].approval.approvers, ['lead@example.com'])

  // Protected (without requiresApproval) environments also park: promotions are not manual triggers.
  state.envs[2] = { ...state.envs[2], requiresApproval: false, approvers: [] }
  state.runs.shift()
  const res2 = await post(route, 'd-stg', {})
  const second = (await res2.json()).runId
  assert.equal(state.runs.find(r => r.id === second).status, 'awaiting_approval')
})

test('rollback redeploys the previous healthy digest and marks the replaced deployment rolled back on success', async () => {
  const { state, mocks } = fixture()
  state.runs.push({ id: 'r0', pipelineId: 'p1', commit: OLD_SHA.slice(0, 7), commitSha: OLD_SHA, branch: 'main', stages: [], status: 'success' })
  state.deployments.push({
    ...state.deployments[0], id: 'd-old', runId: 'r0', commit: OLD_SHA, deployedAt: '2026-01-01T00:00:00Z',
    image: OLD_DIGEST, images: ['reg:5000/acme/app:bbbbbbb'], imageDigests: [OLD_DIGEST], definition: { ...helmStage('dev'), release: 'legacy-{{env}}' },
  })
  const rollback = loadRoute('src/app/api/deployments/[id]/rollback/route.ts', mocks)

  assert.equal((await post(rollback, 'd-old', {})).status, 409, 'only the current deployment can be rolled back')

  state.user = { ...state.user, role: 'viewer' }
  assert.equal((await post(rollback, 'd-dev', {})).status, 403)
  state.user = { ...state.user, role: 'editor' }

  const res = await post(rollback, 'd-dev', { reason: 'bad release' })
  assert.equal(res.status, 201)
  const body = await res.json()
  assert.equal(body.restores, 'd-old')
  const run = state.runs.find(r => r.id === body.runId)
  assert.equal(run.trigger, 'rollback')
  assert.equal(run.commitSha, OLD_SHA)
  assert.equal(run.stages[0].release, 'legacy-{{env}}', 'rollback reuses the restored deployment definition')
  assert.deepEqual(run.promotion.imageDigests, [OLD_DIGEST])
  assert.equal(run.promotion.replacesDeploymentId, 'd-dev')
  assert.equal(state.deployments.find(d => d.id === 'd-dev').status, 'healthy', 'nothing changes before the redeploy succeeds')

  const stageRoute = loadRoute('src/app/api/runs/[id]/stage/route.ts', mocks)
  const report = (status, extra = {}) => stageRoute.POST(
    new Request(`http://localhost/api/runs/${run.id}/stage`, {
      method: 'POST', headers: { 'x-runner-token': 'runner' }, body: JSON.stringify({ stage: 'deploy-dev', status, ...extra }),
    }),
    { params: Promise.resolve({ id: run.id }) },
  )
  assert.equal((await report('running')).status, 200)
  assert.equal((await report('success', {
    deployment: { tool: 'helm', source: 'charts/app release=legacy-dev', namespace: 'app', images: ['reg:5000/acme/app:bbbbbbb', 'bad image!'], imageDigests: [OLD_DIGEST, 'reg/x:latest'] },
  })).status, 200)

  const replaced = state.deployments.find(d => d.id === 'd-dev')
  assert.equal(replaced.status, 'rolled_back')
  assert.equal(replaced.rolledBack, true)
  assert.equal(replaced.rollbackReason, 'bad release')
  const created = state.deployments[0]
  assert.deepEqual(
    { origin: created.origin, rollbackOf: created.rollbackOf, image: created.image, images: created.images, digests: created.imageDigests, tool: created.deployTool, ns: created.k8sNamespace, commit: created.commit },
    { origin: 'rollback', rollbackOf: 'd-dev', image: OLD_DIGEST, images: ['reg:5000/acme/app:bbbbbbb'], digests: [OLD_DIGEST], tool: 'helm', ns: 'app', commit: OLD_SHA },
  )
  assert.equal((await post(rollback, 'd-dev', {})).status, 409, 'already rolled back')
})

test('rollback without an earlier healthy deployment is refused', async () => {
  const { state, mocks } = fixture()
  const rollback = loadRoute('src/app/api/deployments/[id]/rollback/route.ts', mocks)
  const res = await post(rollback, 'd-dev', {})
  assert.equal(res.status, 409)
  assert.equal((await res.json()).reason, 'no_previous_deployment')
  assert.equal(state.runs.length, 1)
})

test('deploy definitions are validated and promotion order may not loop', () => {
  const { deployDefinitionProblems, normalizeDeployFields } = loadRoute('src/lib/deploy-spec.ts', {})
  assert.deepEqual(deployDefinitionProblems({ deployTool: 'kubectl' }), [])
  assert.deepEqual(deployDefinitionProblems(helmStage('dev')), [])
  assert.ok(deployDefinitionProblems({ deployTool: 'helm', chart: '../outside', release: 'x' }).length > 0)
  assert.ok(deployDefinitionProblems({ deployTool: 'helm', chart: 'c', release: 'Bad Release' }).length > 0)
  assert.ok(deployDefinitionProblems({ deployTool: 'kustomize', overlay: '/etc' }).length > 0)
  assert.ok(deployDefinitionProblems({ deployTool: 'kustomize', overlay: '--force' }).length > 0)
  assert.deepEqual(deployDefinitionProblems({ deployTool: 'kustomize', overlay: 'k8s/overlays/{{env}}' }), [])
  assert.deepEqual(normalizeDeployFields({ name: 'd', type: 'deploy', deployTool: 'kubectl', chart: 'x', manifest: 'm' }), { name: 'd', type: 'deploy', manifest: 'm' })

  const { state, mocks } = fixture()
  const { promotionOrderProblem, validateEnvironment } = loadRoute('src/lib/clusters.ts', mocks)
  assert.equal(promotionOrderProblem('dev', 'staging', state.envs, 'e1'), null)
  assert.match(promotionOrderProblem('prod', 'dev', state.envs, 'e3'), /loop/i)
  assert.match(promotionOrderProblem('dev', 'dev', state.envs, 'e1'), /itself/i)
  assert.match(promotionOrderProblem('dev', 'qa', state.envs, 'e1'), /exist/i)
  const created = validateEnvironment({ name: 'qa', type: 'staging', clusterName: 'k3d', promotesTo: 'prod' }, state.envs, state.clusters)
  assert.equal(created.value?.promotesTo, 'prod')
})

test('helm deploy stage runs upgrade --install with resolved values and reports digests', async t => {
  const { executeDeployStage } = await import('../src/agent/deploy-stage.mjs')
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-helm-'))
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(workDir, 'charts', 'app'), { recursive: true })
  fs.writeFileSync(path.join(workDir, 'charts', 'app', 'Chart.yaml'), 'name: app\nversion: 0.1.0\n')
  fs.writeFileSync(path.join(workDir, 'values-staging.yaml'), 'replicas: 2\n')
  const calls = []
  const lines = []
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (args[0] === 'version') return { code: 0, stdout: 'v3.16.0', stderr: '' }
    if (args[0] === 'get' && args[1] === 'manifest') return { code: 0, stdout: 'kind: Deployment\nmetadata:\n  name: app\n', stderr: '' }
    if (args.includes('get') && args.includes('deployment')) return { code: 0, stdout: JSON.stringify({ spec: { template: { spec: { containers: [{ image: DIGEST }] } } } }), stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  const runCommand = async (cmd, args) => { calls.push([cmd, ...args]); return { exitCode: 0, durationMs: 3 } }
  const result = await executeDeployStage({
    run: { promotion: { kind: 'promotion', sourceDeploymentId: 'd', sourceEnvironment: 'dev', images: [], imageDigests: [DIGEST] } },
    stage: helmStage('staging'), workDir, env: { K8S_IMAGE: 'reg:5000/acme/app:new' }, timeoutMs: 600000,
    onLines: l => lines.push(...l), runCommand, exec,
    resolveTemplate: (s, env) => s.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? ''),
    resolveTarget: async () => ({ ok: true, environment: 'staging', cluster: 'k3d', kubeconfigPath: '/k/kc.yaml' }),
  })
  assert.equal(result.exitCode, 0, lines.join('\n'))
  const upgrade = calls.find(c => c[0] === 'helm' && c[1] === 'upgrade')
  assert.deepEqual(upgrade.slice(0, 9), ['helm', 'upgrade', '--install', 'app-staging', path.join(workDir, 'charts', 'app'), '--atomic', '--wait', '--timeout', '570s'])
  assert.ok(upgrade.includes(path.join(workDir, 'values-staging.yaml')))
  assert.ok(upgrade.includes('image.repository=reg:5000/acme/app'))
  assert.ok(upgrade.includes(`image.digest=sha256:${'1'.repeat(64)}`))
  assert.deepEqual(result.deployment, { tool: 'helm', source: 'charts/app release=app-staging', namespace: 'app', images: [DIGEST], imageDigests: [DIGEST] })

  const missing = await executeDeployStage({
    run: {}, stage: helmStage('staging'), workDir, env: {}, timeoutMs: 600000, onLines: l => lines.push(...l), runCommand,
    exec: async () => ({ code: 1, stdout: '', stderr: '', missing: true }), resolveTemplate: s => s,
    resolveTarget: async () => ({ ok: true, environment: 'staging', cluster: 'k3d', kubeconfigPath: '/k/kc.yaml' }),
  })
  assert.equal(missing.exitCode, 1)
  assert.match(lines.at(-1), /helm binary not found/)

  const escape = await executeDeployStage({
    run: {}, stage: { ...helmStage('staging'), valuesFiles: ['../../etc/passwd'] }, workDir, env: {}, timeoutMs: 600000, onLines: l => lines.push(...l), runCommand, exec,
    resolveTemplate: s => s, resolveTarget: async () => ({ ok: true, environment: 'staging', cluster: 'k3d', kubeconfigPath: '/k/kc.yaml' }),
  })
  assert.equal(escape.exitCode, 1)
  assert.match(lines.at(-1), /leaves the repository checkout/)
})

test('kustomize deploy stage applies the environment overlay with kubectl -k and pins promoted digests', async t => {
  const { executeDeployStage, pinImages } = await import('../src/agent/deploy-stage.mjs')
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-kust-'))
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }))
  const overlay = path.join(workDir, 'k8s', 'overlays', 'dev')
  fs.mkdirSync(overlay, { recursive: true })
  fs.writeFileSync(path.join(overlay, 'kustomization.yaml'), 'resources: []\n')
  const calls = []
  const rendered = 'kind: Deployment\nmetadata:\n  name: app\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: reg:5000/acme/app:new\n'
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return args[0] === 'kustomize' ? { code: 0, stdout: rendered, stderr: '' } : { code: 1, stdout: '', stderr: '' } }
  const runCommand = async (cmd, args) => { calls.push([cmd, ...args]); return { exitCode: 0, durationMs: 1 } }
  const base = {
    stage: { name: 'deploy', type: 'deploy', environment: 'dev', deployTool: 'kustomize', overlay: 'k8s/overlays/{{env}}' },
    workDir, env: {}, timeoutMs: 1000, onLines: () => {}, runCommand, exec, resolveTemplate: s => s,
    resolveTarget: async () => ({ ok: true, environment: 'dev', cluster: 'k3d', kubeconfigPath: '/k/kc.yaml', context: 'ctx' }),
  }
  const plain = await executeDeployStage({ ...base, run: {} })
  assert.equal(plain.exitCode, 0)
  assert.deepEqual(calls.find(c => c[0] === 'kubectl' && c.includes('apply')), ['kubectl', '--kubeconfig', '/k/kc.yaml', '--context', 'ctx', 'apply', '-k', overlay])
  assert.equal(plain.deployment.source, 'k8s/overlays/dev')

  calls.length = 0
  const pinned = await executeDeployStage({ ...base, run: { promotion: { kind: 'rollback', sourceDeploymentId: 'd', sourceEnvironment: 'dev', images: [], imageDigests: [DIGEST] } } })
  assert.equal(pinned.exitCode, 0)
  const apply = calls.find(c => c[0] === 'kubectl' && c.includes('apply'))
  assert.equal(apply[apply.length - 2], '-f')
  assert.match(fs.readFileSync(apply.at(-1), 'utf8'), new RegExp(`image: ${DIGEST.replace(/[.]/g, '\\.')}`))

  assert.equal(pinImages('  - image: "docker.io/library/nginx:1"\n    image: other:2\n', [`nginx@sha256:${'3'.repeat(64)}`]),
    `  - image: "nginx@sha256:${'3'.repeat(64)}"\n    image: other:2\n`)
})
