import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, after } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-engine-'))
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

const importAgent = name => import(pathToFileURL(path.join(root, 'src', 'agent', name)).href)
const spec = loadTs('src/lib/pipeline-spec.ts')
const graph = loadTs('src/lib/stage-graph.ts')

// ── Pipeline YAML ────────────────────────────────────────────────────────────

test('pipeline YAML parses stages, maps needs to dependsOn and keeps engine fields', () => {
  const result = spec.parsePipelineYaml(spec.PIPELINE_YAML_EXAMPLE, { environments: ['dev'] })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.deepEqual(result.runsOn, ['linux'])
  const byName = Object.fromEntries(result.stages.map(s => [s.name, s]))
  assert.equal(byName.install.dependsOn, undefined)
  assert.deepEqual(byName.build.dependsOn, ['lint', 'test'])
  assert.deepEqual(byName.build.artifacts, { paths: ['dist/**'], expireDays: 14 })
  assert.equal(byName.install.cache.key, "npm-{{hashFiles('package-lock.json')}}")
  assert.deepEqual(byName.test.reports, { junit: 'reports/*.xml' })
  assert.equal(byName['deploy-dev'].environment, 'dev')
  assert.deepEqual(graph.stageDepths(result.stages), [0, 1, 1, 2, 3])
})

test('pipeline YAML errors carry line numbers', () => {
  const yaml = [
    'stages:',                       // 1
    '  - name: build',               // 2
    '    run: make',                 // 3
    '    colour: red',               // 4  unknown key
    '  - name: build',               // 5  duplicate
    '    run: make again',           // 6
    '  - name: test',                // 7
    '    run: make test',            // 8
    '    needs: [compile]',          // 9  unknown need
    '  - name: ship',                // 10
    '    type: deploy',              // 11 no environment
    '    manifest: x',               // 12
    '  - name: ship2',               // 13
    '    type: deploy',              // 14
    '    environment: mars',         // 15 unknown env
    '    manifest: x',               // 16
  ].join('\n')
  const result = spec.parsePipelineYaml(yaml, { environments: ['dev'] })
  assert.equal(result.ok, false)
  const find = re => result.errors.find(e => re.test(e.message))
  assert.equal(find(/unknown key "colour"/).line, 4)
  assert.equal(find(/Duplicate stage name "build"/).line, 5)
  assert.equal(find(/needs unknown stage "compile"/).line, 9)
  assert.match(find(/must set "environment"/).message, /ship/)
  assert.equal(find(/environment "mars" does not exist/).line, 15)
  assert.match(spec.formatSpecErrors(result.errors), /^\.vyncicd\.yml:4: /m)
})

test('pipeline YAML rejects cycles, top-level typos and k8s stages with artifacts', () => {
  const cycle = spec.parsePipelineYaml('stages:\n  - name: a\n    run: x\n    needs: b\n  - name: b\n    run: y\n    needs: a\n')
  assert.equal(cycle.ok, false)
  assert.match(cycle.errors[0].message, /cycle: (a -> b -> a|b -> a -> b)/)
  const typo = spec.parsePipelineYaml('stage:\n  - name: a\n')
  assert.equal(typo.ok, false)
  assert.equal(typo.errors.find(e => /Unknown top-level key "stage"/.test(e.message)).line, 1)
  const k8s = spec.parsePipelineYaml('executor: kubernetes\nstages:\n  - name: a\n    run: x\n    artifacts: { paths: [dist] }\n')
  assert.equal(k8s.ok, false)
  assert.match(k8s.errors[0].message, /not supported with the kubernetes executor/)
  const traversal = spec.parsePipelineYaml('stages:\n  - name: a\n    run: x\n    artifacts: { paths: [../etc] }\n')
  assert.equal(traversal.ok, false)
})

test('pipeline YAML accepts helm/kustomize deploy fields and validates them', () => {
  const helm = spec.parsePipelineYaml([
    'stages:',
    '  - name: deploy',
    '    type: deploy',
    '    environment: dev',
    '    deployTool: helm',
    '    chart: charts/app',
    '    release: app-{{env}}',
    '    valuesFiles: ["values-{{env}}.yaml"]',
    '    set: { image.tag: "$VYNCICD_IMAGE", replicas: 2 }',
    '',
  ].join('\n'), { environments: ['dev'] })
  assert.equal(helm.ok, true, JSON.stringify(helm.errors))
  assert.deepEqual(
    [helm.stages[0].deployTool, helm.stages[0].chart, helm.stages[0].valuesFiles, helm.stages[0].set],
    ['helm', 'charts/app', ['values-{{env}}.yaml'], { 'image.tag': '$VYNCICD_IMAGE', replicas: '2' }])
  const bad = spec.parsePipelineYaml('stages:\n  - name: d\n    type: deploy\n    environment: dev\n    deployTool: kustomize\n    overlay: ../x\n')
  assert.equal(bad.ok, false)
  assert.match(bad.errors[0].message, /must not leave the repository/)
  const misplaced = spec.parsePipelineYaml('stages:\n  - name: a\n    run: x\n    chart: c\n')
  assert.match(misplaced.errors[0].message, /only valid on deploy stages/)
})

test('repository files are read with git at the pinned commit and missing files fail clearly', async () => {
  const upstream = path.join(scratch, 'git', 'org', 'app.git')
  const work = path.join(scratch, 'work')
  fs.mkdirSync(upstream, { recursive: true })
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(upstream, 'init', '-q', '--bare')
  fs.mkdirSync(work)
  git(work, 'init', '-q', '-b', 'main')
  git(work, 'config', 'user.email', 't@t')
  git(work, 'config', 'user.name', 't')
  fs.writeFileSync(path.join(work, '.vyncicd.yml'), 'stages:\n  - name: first\n    run: echo 1\n')
  git(work, 'add', '.')
  git(work, 'commit', '-q', '-m', 'one')
  const first = git(work, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(work, '.vyncicd.yml'), 'stages:\n  - name: second\n    run: echo 2\n')
  git(work, 'commit', '-q', '-am', 'two')
  git(work, 'push', '-q', upstream, 'main')

  const source = loadTs('src/lib/pipeline-source.ts')
  const settings = { giteaUrl: pathToFileURL(path.join(scratch, 'git')).href, giteaToken: '' }
  const atBranch = await source.readRepoFile('org/app', 'main', '.vyncicd.yml', settings)
  assert.equal(atBranch.ok, true, atBranch.error)
  assert.match(atBranch.content, /second/)
  const pinned = await source.resolvePipelineDefinition({}, { repoFullName: 'org/app', ref: first }, settings)
  assert.equal(pinned.ok, true, pinned.error)
  assert.equal(pinned.sha, first)
  assert.deepEqual(pinned.stages.map(s => s.name), ['first'])
  const missing = await source.resolvePipelineDefinition({ definitionPath: 'ci/none.yml' }, { repoFullName: 'org/app', ref: 'main' }, settings)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /ci\/none\.yml was not found/)
  const bad = await source.readRepoFile('org/app', '--upload-pack=x', '.vyncicd.yml', settings)
  assert.equal(bad.ok, false)
})

// ── Dispatch ─────────────────────────────────────────────────────────────────

function dispatchHarness() {
  const runs = []
  const mocks = {
    '@/lib/data-store': {
      addRun: run => { runs.push(run); return run },
      updateRun: (id, patch) => Object.assign(runs.find(r => r.id === id), patch),
      loadEnvironments: () => [{ name: 'dev' }],
    },
    '@/lib/jenkins': { triggerJenkinsJob: async () => ({}) },
    '@/lib/argocd': { syncArgoApplication: async () => ({}) },
    '@/lib/clusters': { deployStageProblems: () => [] },
  }
  return { runs, dispatch: loadTs('src/lib/pipeline-dispatch.ts', mocks) }
}
const pipeline = {
  id: 'p1', name: 'P', repoId: 'r1', repoFullName: 'org/app', branch: 'main', triggerOn: ['push'], environments: [],
  enabled: true, createdAt: '', updatedAt: '', stages: [{ name: 'ui-stage', type: 'run', run: 'echo ui' }],
}
const context = { repoFullName: 'org/app', branch: 'main', commit: 'abc1234', commitSha: 'a'.repeat(40), commitMessage: '', author: 'a', authorEmail: '', trigger: 'push' }

test('repo-defined runs store the resolved DAG stages, labels and executor', async () => {
  const { dispatch } = dispatchHarness()
  const parsed = spec.parsePipelineYaml('runsOn: [linux]\nstages:\n  - name: a\n    run: x\n  - name: b\n    run: y\n    executor: kubernetes\n    needs: a\n  - name: c\n    run: z\n    needs: a\n')
  const run = await dispatch.startPipelineRun({ ...pipeline, definitionSource: 'repo' }, context, {}, {
    definition: { ok: true, path: '.vyncicd.yml', ref: context.commitSha, sha: context.commitSha, stages: parsed.stages, runsOn: parsed.runsOn },
  })
  assert.equal(run.status, 'pending')
  assert.deepEqual(run.stages.map(s => [s.name, s.dependsOn]), [['a', []], ['b', ['a']], ['c', ['a']]])
  assert.equal(run.stages[1].executor, 'kubernetes')
  assert.equal(run.stages[0].executor, undefined)
  assert.deepEqual(run.runsOn, ['kubernetes', 'linux'])
  assert.equal(run.definitionSource, 'repo')
})

test('an invalid repo definition creates a failed run instead of falling back to UI stages', async () => {
  const { dispatch } = dispatchHarness()
  const run = await dispatch.startPipelineRun({ ...pipeline, definitionSource: 'repo' }, context, {}, {
    definition: { ok: false, path: '.vyncicd.yml', ref: 'main', error: 'Pipeline file .vyncicd.yml was not found' },
  })
  assert.equal(run.status, 'failed')
  assert.deepEqual(run.stages, [])
  assert.match(run.error, /was not found/)
})

test('UI pipelines without needs keep linear runs without dependency fields', async () => {
  const { dispatch } = dispatchHarness()
  const run = await dispatch.startPipelineRun({ ...pipeline, stages: [{ name: 'a', type: 'run', run: 'x' }, { name: 'b', type: 'run', run: 'y' }] }, context, {})
  assert.equal(run.status, 'pending')
  assert.ok(run.stages.every(s => !('dependsOn' in s) && !('executor' in s)))
  assert.equal(run.runsOn, undefined)
})

// ── DAG approval gates ───────────────────────────────────────────────────────

function gateHarness({ environments, stages, trigger = 'push' }) {
  const state = {
    runs: [{
      id: 'run-1', pipelineId: 'p1', pipelineName: 'P', repoFullName: 'o/r', branch: 'main', commit: 'abc',
      commitMessage: '', author: 'a', authorEmail: '', trigger, status: 'running', startedAt: new Date().toISOString(),
      stages: stages.map(s => ({ logs: [], retries: 0, status: 'pending', ...s })),
    }],
    user: { id: 'u1', email: 'admin@test', role: 'admin' },
  }
  const mocks = {
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/auth': { requireRole: async () => state.user },
    '@/lib/audit-store': { recordAuditBestEffort() {} },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
    '@/lib/clusters': { resolveDeployTarget: () => ({ ok: false }) },
    '@/lib/vault-store': { secretsForRun: () => ({ pipeline: { PIPE: 'v' }, environments: {} }) },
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
  const stage = loadTs('src/app/api/runs/[id]/stage/route.ts', mocks)
  const approval = loadTs('src/app/api/runs/[id]/approval/route.ts', mocks)
  const vaultRoute = loadTs('src/app/api/runner/vault/route.ts', mocks)
  const params = { params: Promise.resolve({ id: 'run-1' }) }
  const json = body => ({ headers: new Headers({ 'x-runner-token': 'runner' }), json: async () => body })
  return {
    state,
    run: () => state.runs[0],
    stageOf: name => state.runs[0].stages.find(s => s.name === name),
    report: (name, status) => stage.POST(json({ stage: name, status }), params),
    decide: decision => approval.POST(json({ decision }), params),
    vault: name => vaultRoute.GET({ headers: new Headers({ 'x-runner-token': 'runner' }), nextUrl: new URL(`http://x/api/runner/vault?runId=run-1&stage=${name}`) }),
  }
}

const dagStages = [
  { name: 'build', type: 'build', dependsOn: [] },
  { name: 'deploy', type: 'deploy', environment: 'prod', dependsOn: ['build'] },
  { name: 'lint', type: 'run', dependsOn: ['build'] },
  { name: 'smoke', type: 'test', dependsOn: ['deploy'] },
]
const prod = [{ name: 'prod', protected: true, requiresApproval: false, approvers: [] }]

test('DAG gates block only dependants; independent branches keep running', async () => {
  const h = gateHarness({ environments: prod, stages: dagStages })
  assert.equal((await h.report('lint', 'running')).status, 409, 'lint cannot start before build')
  assert.equal((await h.report('build', 'running')).status, 200)
  assert.equal((await h.report('build', 'success')).status, 200)

  const gated = await h.report('deploy', 'running')
  assert.equal(gated.status, 409)
  assert.equal(h.stageOf('deploy').approval.status, 'pending')
  assert.equal(h.run().status, 'awaiting_approval')

  assert.equal((await h.report('lint', 'running')).status, 200, 'independent branch still runs')
  assert.equal((await h.vault('lint')).status, 200)
  assert.equal((await h.report('smoke', 'running')).status, 409, 'dependant of an unapproved gate cannot start')
  assert.equal((await h.vault('smoke')).status, 409, 'and receives no secrets')
  assert.equal((await h.report('lint', 'success')).status, 200)
  assert.equal(h.run().status, 'awaiting_approval')

  assert.equal((await h.decide('approve')).status, 200)
  assert.equal(h.run().status, 'pending', 'nothing running → back to the queue')
  assert.equal((await h.report('deploy', 'running')).status, 200)
  assert.equal((await h.report('smoke', 'running')).status, 409, 'smoke still waits for deploy to finish')
  assert.equal((await h.report('deploy', 'success')).status, 200)
  assert.equal((await h.report('smoke', 'running')).status, 200)
  assert.equal((await h.report('smoke', 'success')).status, 200)
})

test('rejecting a DAG gate cancels the run and skips everything still open', async () => {
  const h = gateHarness({ environments: prod, stages: dagStages })
  await h.report('build', 'running')
  await h.report('build', 'success')
  await h.report('deploy', 'running')
  assert.equal((await h.decide('reject')).status, 200)
  assert.equal(h.run().status, 'cancelled')
  assert.deepEqual(h.run().stages.map(s => s.status), ['success', 'cancelled', 'skipped', 'skipped'])
})

test('deriveRunStatus handles parallel branches', () => {
  const { deriveRunStatus } = loadTs('src/lib/approvals.ts', { '@/lib/data-store': {} })
  const run = (stages, status = 'running') => ({ status, stages: stages.map(([name, s, extra]) => ({ name, status: s, logs: [], retries: 0, dependsOn: [], ...extra })) })
  assert.equal(deriveRunStatus(run([['a', 'failed'], ['b', 'running']])), 'running', 'failure waits for in-flight branches')
  assert.equal(deriveRunStatus(run([['a', 'failed'], ['b', 'success']])), 'failed')
  assert.equal(deriveRunStatus(run([['a', 'pending', { approval: { status: 'pending' } }], ['b', 'running']])), 'awaiting_approval')
  assert.equal(deriveRunStatus(run([['a', 'success'], ['b', 'skipped']])), 'success')
})

// ── Runners & claiming ───────────────────────────────────────────────────────

test('runs are claimed atomically and only by runners with every required label', () => {
  const state = { runs: [
    { id: 'r1', status: 'pending', startedAt: '2024-01-01T00:00:02Z', runsOn: ['gpu', 'linux'] },
    { id: 'r2', status: 'pending', startedAt: '2024-01-01T00:00:01Z' },
    { id: 'r3', status: 'pending', startedAt: '2024-01-01T00:00:03Z', executionMode: 'jenkinsfile' },
    { id: 'r4', status: 'running', startedAt: '2024-01-01T00:00:00Z' },
  ], runners: [] }
  const store = loadTs('src/lib/runner-store.ts', {
    '@/lib/data-store': {
      loadRuns: () => state.runs,
      updateRun: (id, patch) => { const r = state.runs.find(x => x.id === id); Object.assign(r, patch); return r },
      loadRunnerRecords: () => state.runners,
      saveRunnerRecords: r => { state.runners = r },
    },
  })
  assert.equal(store.labelsMatch(['linux'], ['linux', 'docker']), true)
  assert.equal(store.labelsMatch(['linux', 'gpu'], ['linux']), false)
  assert.equal(store.labelsMatch(undefined, []), true)

  assert.deepEqual(store.claimRuns('a', ['linux'], 5).map(r => r.id), ['r2'], 'r1 needs gpu; r3 is not native')
  assert.deepEqual(store.claimRuns('b', ['linux'], 5), [], 'a claimed run is never handed out twice')
  const gpu = store.claimRuns('c', ['gpu', 'linux', 'x'], 5)
  assert.deepEqual(gpu.map(r => [r.id, r.claimedBy, r.status]), [['r1', 'c', 'running']])

  store.recordHeartbeat({ id: 'a', labels: ['linux', 'bad label!', 'linux'], capacity: 2 }, new Date(Date.now() - 120_000))
  store.recordHeartbeat({ id: 'b', labels: [] })
  const listed = store.listRunners()
  assert.deepEqual(listed.map(r => [r.id, r.online]), [['b', true], ['a', false]])
  assert.deepEqual(listed[1].labels, ['linux'])
  assert.equal(store.validRunnerId('../x'), false)
})

// ── Artifacts & JUnit ────────────────────────────────────────────────────────

function artifactHarness() {
  process.env.VYNCICD_ARTIFACT_DIR = path.join(scratch, 'artifacts')
  const state = { records: [], runs: [{ id: 'run-1' }] }
  const store = loadTs('src/lib/artifact-store.ts', {
    '@/lib/data-store': {
      loadRuns: () => state.runs,
      loadArtifactRecords: () => state.records,
      saveArtifactRecords: r => { state.records = r },
    },
  })
  return { state, store }
}
const streamOf = buf => new Blob([buf]).stream()

test('artifact chunks are appended in order and verified by size and sha256', async () => {
  const { state, store } = artifactHarness()
  const data = crypto.randomBytes(3000)
  const sha256 = crypto.createHash('sha256').update(data).digest('hex')
  const uploadId = crypto.randomUUID()
  assert.equal(await store.appendArtifactChunk({ runId: 'run-1', uploadId, offset: 0, body: streamOf(data.subarray(0, 1000)) }), 1000)
  await assert.rejects(store.appendArtifactChunk({ runId: 'run-1', uploadId, offset: 0, body: streamOf(data.subarray(1000)) }), /offset mismatch/)
  assert.equal(await store.appendArtifactChunk({ runId: 'run-1', uploadId, offset: 1000, body: streamOf(data.subarray(1000)) }), 3000)
  const record = store.finalizeArtifact({ runId: 'run-1', uploadId, stage: 'build', name: 'artifacts.tar.gz', kind: 'artifact', size: 3000, sha256 })
  assert.deepEqual(fs.readFileSync(store.artifactFilePath(record)), data)
  assert.equal(store.listArtifacts('run-1').length, 1)

  const corrupt = crypto.randomUUID()
  await store.appendArtifactChunk({ runId: 'run-1', uploadId: corrupt, offset: 0, body: streamOf(data) })
  assert.throws(() => store.finalizeArtifact({ runId: 'run-1', uploadId: corrupt, stage: 'build', name: 'x', kind: 'artifact', size: 3000, sha256: '0'.repeat(64) }), /mismatch/)

  await assert.rejects(store.appendArtifactChunk({ runId: 'run-1', uploadId: '../../evil', offset: 0, body: streamOf(data) }), /Invalid upload/)
  assert.equal(store.artifactFilePath({ file: '../outside.bin' }), null)
  assert.equal(store.artifactFilePath({ file: '/etc/passwd' }), null)

  state.records = state.records.map(r => ({ ...r, expiresAt: new Date(Date.now() - 1000).toISOString() }))
  assert.equal(store.pruneArtifacts(), 1)
  assert.equal(fs.existsSync(path.join(scratch, 'artifacts', record.file)), false)
})

test('JUnit XML is summarised without a parser dependency', () => {
  const { store } = artifactHarness()
  const report = store.parseJunitXml([
    `<?xml version="1.0"?><testsuites><testsuite name="math">
      <testcase name="adds" classname="calc"/>
      <testcase name="divides &amp; conquers" classname="calc"><failure message="expected 2 &lt; 1"><![CDATA[stack <here>]]></failure></testcase>
      <testcase name="later"><skipped/></testcase>
    </testsuite></testsuites>`,
    '<testsuite name="io"><testcase name="reads"><error>boom\nmore</error></testcase></testsuite>',
  ])
  assert.deepEqual({ ...report, failures: undefined }, { tests: 4, passed: 1, failed: 2, skipped: 1, failures: undefined })
  assert.deepEqual(report.failures, [
    { suite: 'calc', name: 'divides & conquers', message: 'expected 2 < 1' },
    { suite: 'io', name: 'reads', message: 'boom' },
  ])
})

// ── Runner helpers ───────────────────────────────────────────────────────────

test('runner scheduling picks ready DAG stages and restores outputs from other sessions', async () => {
  const s = await importAgent('stage-scheduler.mjs')
  assert.deepEqual(s.runnerLabels(' linux, docker,,bad label,linux', true), ['docker', 'kubernetes', 'linux'])
  const run = { stages: [
    { name: 'a', status: 'success', dependsOn: [] },
    { name: 'b', status: 'success', dependsOn: ['a'] },
    { name: 'c', status: 'pending', dependsOn: ['b'] },
    { name: 'd', status: 'pending', dependsOn: ['a'] },
    { name: 'e', status: 'pending', dependsOn: ['c', 'd'] },
  ] }
  assert.equal(s.isDagRun(run), true)
  const state = new Map(run.stages.map(x => [x.name, x.status === 'success' ? 'success' : 'pending']))
  assert.deepEqual(s.readyStages(run, state), ['c', 'd'])
  assert.deepEqual(s.readyStages(run, state, new Set(['c'])), ['d'], 'parked stages are not started')
  assert.deepEqual(s.stagesToRestore(run, 'e').sort(), ['a', 'b'])
  assert.deepEqual(s.stagesToRestore(run, 'e', new Set(['b'])), ['a'])
  const linear = { stages: [{ name: 'x', status: 'success' }, { name: 'y', status: 'success' }, { name: 'z', status: 'pending' }] }
  assert.equal(s.isDagRun(linear), false)
  assert.deepEqual(s.stagesToRestore(linear, 'z'), ['x', 'y'])
})

test('workspace globs, cache keys and LRU cache pruning', async () => {
  const w = await importAgent('workspace-files.mjs')
  const ws = path.join(scratch, 'ws')
  for (const f of ['dist/a.js', 'dist/sub/b.js', 'src/c.ts', 'package-lock.json', 'reports/junit.xml', '.git/config']) {
    fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true })
    fs.writeFileSync(path.join(ws, f), f)
  }
  assert.deepEqual(w.expandGlobs(ws, ['dist/**']), ['dist/a.js', 'dist/sub/b.js'])
  assert.deepEqual(w.expandGlobs(ws, ['**/*.js', 'src']), ['dist/a.js', 'dist/sub/b.js', 'src'])
  assert.deepEqual(w.expandGlobs(ws, ['reports/*.xml', '../outside', '/etc/passwd']), ['reports/junit.xml'])
  assert.deepEqual(w.expandGlobs(ws, ['**/config']), [], '.git is never collected')

  const key1 = w.resolveCacheKey("npm-{{hashFiles('package-lock.json')}}-${BRANCH}", ws, { BRANCH: 'main' })
  assert.match(key1, /^npm-[0-9a-f]{16}-main$/)
  fs.writeFileSync(path.join(ws, 'package-lock.json'), 'changed')
  assert.notEqual(w.resolveCacheKey("npm-{{hashFiles('package-lock.json')}}", ws), key1.replace(/-main$/, ''))
  assert.notEqual(w.cacheEntryId({ pipelineId: 'p', branch: 'main' }, 'k'), w.cacheEntryId({ pipelineId: 'p', branch: 'evil' }, 'k'))

  const cache = path.join(scratch, 'cache')
  fs.mkdirSync(cache)
  const now = Date.now() / 1000
  for (const [i, name] of ['old', 'mid', 'new'].entries()) {
    const f = path.join(cache, `${name}.tgz`)
    fs.writeFileSync(f, Buffer.alloc(1000))
    fs.utimesSync(f, now - 100 + i * 10, now - 100 + i * 10)
  }
  assert.equal(w.pruneCache(cache, 2000), 1)
  assert.deepEqual(fs.readdirSync(cache).sort(), ['mid.tgz', 'new.tgz'])
})

test('kubernetes pod and secret manifests keep secrets out of the pod spec', async () => {
  const k = await importAgent('k8s-executor.mjs')
  const config = k.k8sConfig({ RUNNER_K8S_NAMESPACE: 'builds', RUNNER_K8S_CPU_LIMIT: '3' })
  const name = k.resourceName('run_ABC-123', 'Unit Tests!', 'f00')
  assert.match(name, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/)
  assert.ok(name.length <= 63)
  const labels = k.resourceLabels({ runId: 'run_ABC-123', stageName: 'Unit Tests!', runnerId: 'host-1' })
  assert.equal(labels['app.kubernetes.io/managed-by'], 'vyncicd')
  assert.ok(Object.values(labels).every(v => /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/.test(v)))

  const variables = { API_TOKEN: 's3cret-value', CI: 'true', 'bad-name': 'x' }
  const secret = k.buildSecretManifest({ name: `${name}-env`, namespace: 'builds', labels, variables, gitUrl: 'https://oauth2:tok@git/o/r.git' })
  assert.deepEqual(Object.keys(secret.stringData).sort(), ['API_TOKEN', 'CI', 'VYNCICD_GIT_URL'])

  const pod = k.buildPodManifest({
    name, namespace: 'builds', labels, secretName: `${name}-env`, image: '', command: 'npm test',
    gitRef: 'a'.repeat(40), variables, timeoutSeconds: 600, config,
  })
  const serialized = JSON.stringify(pod)
  assert.ok(!serialized.includes('s3cret-value') && !serialized.includes('tok@'), 'no secret values in the pod spec')
  assert.equal(pod.spec.restartPolicy, 'Never')
  assert.equal(pod.spec.automountServiceAccountToken, false)
  assert.equal(pod.spec.activeDeadlineSeconds, 720)
  const [init] = pod.spec.initContainers
  const [build] = pod.spec.containers
  assert.equal(build.image, 'node:20-bookworm')
  assert.deepEqual(build.command, ['sh', '-c', 'npm test'])
  assert.equal(build.resources.limits.cpu, '3')
  assert.deepEqual(build.env.map(e => [e.name, e.valueFrom.secretKeyRef.key]), [['API_TOKEN', 'API_TOKEN'], ['CI', 'CI']])
  assert.ok(!build.env.some(e => e.name === 'VYNCICD_GIT_URL'), 'build container never sees the clone credentials')
  assert.ok(init.env.some(e => e.name === 'VYNCICD_GIT_URL' && e.valueFrom.secretKeyRef))
  assert.equal(init.env.find(e => e.name === 'VYNCICD_GIT_REF').value, 'a'.repeat(40))
  assert.equal(build.securityContext.allowPrivilegeEscalation, false)

  assert.deepEqual(k.podProgress({ status: { initContainerStatuses: [{ name: 'clone', state: { terminated: { exitCode: 128 } } }] } }), { state: 'clone_failed', exitCode: 128, reason: undefined })
  assert.equal(k.podProgress({ status: { containerStatuses: [{ name: 'build', state: { terminated: { exitCode: 3 } } }] } }).exitCode, 3)
  assert.equal(k.podProgress({ status: { containerStatuses: [{ name: 'build', state: { waiting: { reason: 'ImagePullBackOff' } } }] } }).state, 'error')
  assert.equal(k.podProgress({ status: { phase: 'Pending' } }).state, 'pending')
})

test('runner heartbeat accepts the runnerId field the runner agent sends', async () => {
  const seen = []
  const route = loadTs('src/app/api/runner/heartbeat/route.ts', {
    '@/lib/server-secrets': { runnerTokenValid: () => true },
    '@/lib/runner-store': { validRunnerId: id => typeof id === 'string' && id.length > 0, recordHeartbeat: r => { seen.push(r); return r } },
  })
  const post = body => route.POST(new Request('http://x/api/runner/heartbeat', { method: 'POST', body: JSON.stringify(body) }))
  assert.equal((await post({ runnerId: 'host-1', labels: ['linux'] })).status, 200)
  assert.equal(seen[0].id, 'host-1')
  assert.equal('runnerId' in seen[0], false)
  assert.equal((await post({ labels: [] })).status, 400)
})
