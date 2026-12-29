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
    if (name.startsWith('@/')) return loadRoute(`src/${name.slice(2)}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

function harness({ environments, trigger = 'push', stages, user = { id: 'u1', email: 'admin@test', role: 'admin' } }) {
  const state = {
    runs: [{
      id: 'run-1', pipelineId: 'p1', pipelineName: 'P', repoFullName: 'o/r', branch: 'main', commit: 'abc',
      commitMessage: '', author: 'a', authorEmail: '', trigger, status: 'running', startedAt: new Date().toISOString(),
      stages: stages.map(s => ({ logs: [], retries: 0, status: 'pending', ...s })),
    }],
    audits: [],
    user,
  }
  const mocks = {
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/auth': { requireRole: async () => state.user },
    '@/lib/audit-store': { recordAuditBestEffort: (...args) => state.audits.push(args) },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
    '@/lib/clusters': { resolveDeployTarget: () => ({ ok: false }) },
    '@/lib/vault-store': {
      secretsForRun: ({ stages }) => ({
        pipeline: { PIPE: 'pipeline-value' },
        environments: Object.fromEntries(stages.filter(s => s.type === 'deploy' && s.environment).map(s => [s.environment, { DB: 'env-value' }])),
      }),
    },
    '@/lib/data-store': {
      loadRuns: () => state.runs,
      loadEnvironments: () => environments,
      loadPipelines: () => [],
      savePipelines() {},
      addDeployment: () => ({ id: 'd1' }),
      updateRun: (id, patch) => {
        const idx = state.runs.findIndex(r => r.id === id)
        if (idx === -1) return null
        state.runs[idx] = { ...state.runs[idx], ...patch }
        return state.runs[idx]
      },
    },
  }
  const stage = loadRoute('src/app/api/runs/[id]/stage/route.ts', mocks)
  const approval = loadRoute('src/app/api/runs/[id]/approval/route.ts', mocks)
  const runRoute = loadRoute('src/app/api/runs/[id]/route.ts', mocks)
  const vaultRoute = loadRoute('src/app/api/runner/vault/route.ts', mocks)
  const params = { params: Promise.resolve({ id: 'run-1' }) }
  const json = body => ({ headers: new Headers({ 'x-runner-token': 'runner' }), json: async () => body })
  return {
    state,
    run: () => state.runs[0],
    report: (name, status) => stage.POST(json({ stage: name, status }), params),
    decide: (decision, comment) => approval.POST(json({ decision, comment }), params),
    patch: status => runRoute.PATCH(json({ status }), params),
    vault: name => vaultRoute.GET({ headers: new Headers({ 'x-runner-token': 'runner' }), nextUrl: new URL(`http://x/api/runner/vault?runId=run-1&stage=${name}`) }),
  }
}

const deploy = { name: 'deploy', type: 'deploy', environment: 'prod' }

test('a deploy to an approval-required environment is parked until an approver approves it', async () => {
  const h = harness({
    environments: [{ name: 'prod', protected: true, requiresApproval: true, approvers: ['Lead@Test'] }],
    stages: [{ name: 'build', type: 'build', status: 'success' }, deploy],
  })

  const blocked = await h.report('deploy', 'running')
  assert.equal(blocked.status, 409)
  assert.equal((await blocked.json()).code, 'approval_required')
  assert.equal(h.run().status, 'awaiting_approval')
  assert.equal(h.run().stages[1].status, 'pending')
  assert.deepEqual(h.run().stages[1].approval.approvers, ['lead@test'])
  assert.equal((await h.report('deploy', 'running')).status, 409, 'retries stay blocked while waiting')

  assert.equal((await h.decide('approve')).status, 403, 'admins cannot bypass an explicit approver list')
  assert.equal(h.state.audits.at(-1)[2], 'denied')

  h.state.user = { id: 'u2', email: 'lead@test', role: 'viewer' }
  const approved = await h.decide('approve', 'ship it')
  assert.equal(approved.status, 200)
  assert.equal(h.run().status, 'pending', 'approved runs return to the runner queue')
  assert.equal(h.run().stages[1].approval.decidedBy, 'lead@test')
  assert.equal(h.run().stages[1].approval.comment, 'ship it')

  assert.equal((await h.report('deploy', 'running')).status, 200)
  assert.equal(h.run().status, 'running')
})

test('rejecting an approval cancels the run and skips the remaining stages', async () => {
  const h = harness({
    environments: [{ name: 'prod', protected: true, requiresApproval: false, approvers: [] }],
    stages: [deploy, { name: 'smoke', type: 'test' }],
  })
  assert.equal((await h.report('deploy', 'running')).status, 409)
  assert.match(h.run().stages[0].approval.reason, /Protected environment "prod" reached by push trigger/)

  h.state.user = { id: 'u3', email: 'dev@test', role: 'editor' }
  assert.equal((await h.decide('reject')).status, 403, 'only admins decide when no approvers are listed')

  h.state.user = { id: 'u1', email: 'admin@test', role: 'admin' }
  assert.equal((await h.decide('reject', 'not today')).status, 200)
  assert.equal(h.run().status, 'cancelled')
  assert.deepEqual(h.run().stages.map(s => s.status), ['cancelled', 'skipped'])
  assert.ok(h.run().finishedAt)

  const late = await h.report('deploy', 'running')
  assert.equal(late.status, 409)
  assert.equal((await late.json()).code, 'approval_rejected')
  assert.equal((await h.decide('approve')).status, 409, 'decisions are final')
})

test('manual triggers to protected environments and ungated stages run without approval', async () => {
  const h = harness({
    trigger: 'manual',
    environments: [{ name: 'prod', protected: true, requiresApproval: false, approvers: [] }],
    stages: [deploy],
  })
  assert.equal((await h.report('deploy', 'running')).status, 200)
  assert.equal(h.run().status, 'running')

  const manual = harness({ environments: [], stages: [{ name: 'gate', type: 'manual' }] })
  assert.equal((await manual.report('gate', 'running')).status, 409, 'manual stages always gate')
})

test('a runner token cannot finish a gated stage or the run without approval, nor read its secrets early', async () => {
  const h = harness({
    environments: [{ name: 'prod', protected: true, requiresApproval: true, approvers: [] }],
    stages: [{ name: 'build', type: 'build', status: 'running' }, deploy],
  })
  const vaultBody = async name => { const res = await h.vault(name); return { status: res.status, body: await res.json() } }

  assert.deepEqual(await vaultBody('build'), { status: 200, body: { variables: { PIPE: 'pipeline-value' } } })
  assert.equal((await vaultBody('deploy')).status, 409, 'deploy secrets are not released while build runs')

  const skipGate = await h.report('deploy', 'success')
  assert.equal(skipGate.status, 409)
  assert.equal((await skipGate.json()).code, 'approval_required')
  assert.equal(h.run().stages[1].status, 'pending')

  assert.equal((await h.report('build', 'success')).status, 200)
  assert.equal((await h.patch('success')).status, 409, 'run cannot succeed with an unapproved gated stage')

  assert.equal((await h.report('deploy', 'running')).status, 409)
  assert.equal(h.run().status, 'awaiting_approval')
  assert.equal((await h.patch('running')).status, 409, 'runner cannot reclaim a run waiting for approval')
  assert.equal((await h.patch('success')).status, 409)

  assert.equal((await h.decide('approve')).status, 200)
  assert.equal((await h.patch('running')).status, 200, 'runner re-claims the approved run')
  assert.equal((await h.report('deploy', 'running')).status, 200)
  assert.deepEqual(await vaultBody('deploy'), { status: 200, body: { variables: { PIPE: 'pipeline-value', DB: 'env-value' } } })
  assert.equal((await h.report('deploy', 'success')).status, 200)
  assert.equal(h.run().status, 'success')
})

test('a stage cannot report a result before it started', async () => {
  const h = harness({ environments: [], stages: [{ name: 'build', type: 'build' }] })
  const res = await h.report('build', 'success')
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'stage_not_running')
})

test('a gated stage cannot be skipped and later stages cannot jump past a manual gate', async () => {
  const h = harness({
    environments: [{ name: 'prod', protected: true, requiresApproval: true, approvers: [] }],
    stages: [{ name: 'build', type: 'build', status: 'running' }, { name: 'gate', type: 'manual' }, deploy],
  })
  const skip = await h.report('gate', 'skipped')
  assert.equal(skip.status, 409, 'an unstarted stage cannot be skipped without an earlier failure')
  assert.equal((await h.report('deploy', 'running')).status, 409, 'stages start in order')
  assert.equal((await h.vault('deploy')).status, 409)

  assert.equal((await h.report('build', 'success')).status, 200)
  assert.equal((await h.report('gate', 'running')).status, 409)
  assert.equal(h.run().status, 'awaiting_approval')
  assert.equal((await h.report('gate', 'skipped')).status, 409, 'no updates while awaiting approval')
  const jump = await h.report('deploy', 'running')
  assert.equal(jump.status, 409)
  assert.equal((await jump.json()).code, 'approval_required')
  assert.equal(h.run().status, 'awaiting_approval')
  assert.deepEqual(h.run().stages.map(s => s.status), ['success', 'pending', 'pending'])
})

test('runner failure flow still retries and skips the remaining stages', async () => {
  const h = harness({ environments: [], stages: [{ name: 'build', type: 'build', status: 'running' }, { name: 'test', type: 'test' }] })
  assert.equal((await h.report('build', 'failed')).status, 200)
  assert.equal(h.run().status, 'failed')
  assert.equal((await h.report('build', 'pending')).status, 200, 'retry re-queues the failed stage')
  assert.equal((await h.report('build', 'running')).status, 200)
  assert.equal((await h.report('build', 'failed')).status, 200)
  assert.equal((await h.report('test', 'skipped')).status, 200, 'stages after a failure are skipped')
  assert.deepEqual(h.run().stages.map(s => s.status), ['failed', 'skipped'])
})
