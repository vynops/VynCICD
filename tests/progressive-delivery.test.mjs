import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  COLOR_LABEL, TRACK_LABEL, CANARY_OF_LABEL, canaryDeployment, canaryIngress, canaryReplicaPlan, colorDeployment, compareMetric,
  evaluateHttp, evaluatePods, manifestImages, manifestObjects, nextColor, previewService, prometheusValue, reapplyable, selectTargets,
} from '../src/agent/progressive-deploy.mjs'
import { executeDeployStage } from '../src/agent/deploy-stage.mjs'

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
    if (name.startsWith('@/')) return loadRoute(`${path.join('src', name.slice(2))}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

const MANIFEST = `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
  namespace: web
data:
  MODE: prod
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
  namespace: web
spec:
  replicas: 4
  selector:
    matchLabels:
      app: app
  template:
    metadata:
      labels:
        app: app
        tier: web
    spec:
      containers:
        - name: app
          image: \${K8S_IMAGE}
---
apiVersion: v1
kind: Service
metadata:
  name: app
  namespace: web
spec:
  type: NodePort
  selector:
    app: app
  ports:
    - port: 80
      targetPort: 8080
      nodePort: 30080
`

const pod = (name, { ready = true, restarts = 0, waiting, created = new Date().toISOString() } = {}) => ({
  metadata: { name, creationTimestamp: created },
  status: {
    conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
    containerStatuses: [{ name: 'app', restartCount: restarts, state: waiting ? { waiting: { reason: waiting } } : { running: {} } }],
  },
})

// ─── Manifest generation ─────────────────────────────────────────────────────

test('blue-green manifests: colored deployment, preview service and color alternation', () => {
  const t = selectTargets(manifestObjects(MANIFEST), {}, { requireService: true })
  assert.equal(t.deployment.metadata.name, 'app')
  assert.equal(t.service.metadata.name, 'app')
  assert.deepEqual(t.others.map(o => o.kind), ['ConfigMap'])
  assert.equal(t.namespace, 'web')

  const green = colorDeployment(t.deployment, 'green')
  assert.equal(green.metadata.name, 'app-green')
  assert.deepEqual(green.spec.selector.matchLabels, { app: 'app', [COLOR_LABEL]: 'green' })
  assert.deepEqual(green.spec.template.metadata.labels, { app: 'app', tier: 'web', [COLOR_LABEL]: 'green' })
  assert.equal(t.deployment.metadata.name, 'app', 'the source object is not mutated')

  const preview = previewService(t.service, 'green')
  assert.equal(preview.metadata.name, 'app-preview')
  assert.equal(preview.spec.type, 'ClusterIP')
  assert.deepEqual(preview.spec.selector, { app: 'app', [COLOR_LABEL]: 'green' })
  assert.equal(preview.spec.ports[0].nodePort, undefined, 'node ports are not copied')

  assert.equal(nextColor(undefined), 'blue')
  assert.equal(nextColor('blue'), 'green')
  assert.equal(nextColor('green'), 'blue')

  const two = manifestObjects(`${MANIFEST}---\nkind: Deployment\nmetadata:\n  name: worker\nspec:\n  selector:\n    matchLabels:\n      app: worker\n  template:\n    metadata:\n      labels:\n        app: worker\n`)
  assert.throws(() => selectTargets(two, {}, { block: 'blueGreen' }), /exactly one Deployment.*blueGreen\.deployment/)
  assert.equal(selectTargets(two, { deployment: 'worker' }).deployment.metadata.name, 'worker')
  assert.throws(() => selectTargets(manifestObjects('kind: Deployment\nmetadata:\n  name: app\nspec:\n  selector:\n    matchLabels:\n      app: app\n  template:\n    metadata:\n      labels:\n        app: app\n'), {}, { requireService: true }), /needs a Service/)
})

test('canary manifests: replica plan, canary deployment labels and NGINX canary ingress', () => {
  assert.deepEqual(canaryReplicaPlan(4, 20), { canary: 1, stable: 4, effectiveWeight: 20 })
  assert.deepEqual(canaryReplicaPlan(3, 50), { canary: 3, stable: 3, effectiveWeight: 50 })
  assert.deepEqual(canaryReplicaPlan(1, 20), { canary: 1, stable: 1, effectiveWeight: 50 }, 'precision depends on the replica count')
  assert.deepEqual(canaryReplicaPlan(10, 25, true), { canary: 3, stable: 10, effectiveWeight: 25 })

  const { deployment, service } = selectTargets(manifestObjects(MANIFEST))
  const replica = canaryDeployment(deployment, 2)
  assert.equal(replica.metadata.name, 'app-canary')
  assert.equal(replica.spec.replicas, 2)
  assert.deepEqual(replica.spec.selector.matchLabels, { app: 'app', [TRACK_LABEL]: 'canary' })
  assert.deepEqual(replica.spec.template.metadata.labels, { app: 'app', tier: 'web', [TRACK_LABEL]: 'canary' }, 'the Service selector still matches canary pods')

  const viaIngress = canaryDeployment(deployment, 1, { ingressMode: true, serviceSelector: service.spec.selector })
  assert.deepEqual(viaIngress.spec.template.metadata.labels, { tier: 'web', [CANARY_OF_LABEL]: 'app', [TRACK_LABEL]: 'canary' }, 'the stable Service no longer reaches canary pods')

  const ingress = canaryIngress({
    apiVersion: 'networking.k8s.io/v1', kind: 'Ingress',
    metadata: { name: 'web', namespace: 'web', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}', 'nginx.ingress.kubernetes.io/canary-weight': '5', keep: 'me' } },
    spec: { rules: [{ host: 'app.example.com', http: { paths: [{ path: '/', backend: { service: { name: 'app', port: { number: 80 } } } }, { path: '/x', backend: { service: { name: 'other', port: { number: 80 } } } }] } }] },
  }, 'app', 'app-canary', 30)
  assert.equal(ingress.metadata.name, 'web-canary')
  assert.deepEqual(ingress.metadata.annotations, { keep: 'me', 'nginx.ingress.kubernetes.io/canary': 'true', 'nginx.ingress.kubernetes.io/canary-weight': '30' })
  assert.deepEqual(ingress.spec.rules[0].http.paths.map(p => p.backend.service.name), ['app-canary', 'other'])

  const live = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'app', namespace: 'web', uid: 'u', resourceVersion: '9', annotations: { 'deployment.kubernetes.io/revision': '3', team: 'a' } }, spec: { replicas: 4 }, status: { readyReplicas: 4 } }
  assert.deepEqual(reapplyable(live), { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'app', namespace: 'web', annotations: { team: 'a' } }, spec: { replicas: 4 } })
  assert.deepEqual(manifestImages(MANIFEST.replace('${K8S_IMAGE}', 'reg/app:2')), ['reg/app:2'])
})

// ─── Analysis evaluation ─────────────────────────────────────────────────────

test('analysis verdicts: pod readiness, restarts/CrashLoop, HTTP success rate and Prometheus thresholds', () => {
  const since = Date.parse('2026-01-01T00:00:00Z')
  const fresh = '2026-01-01T00:05:00Z'
  assert.equal(evaluatePods([pod('a', { created: fresh }), pod('b', { created: fresh })], { expected: 2, sinceMs: since }).readiness.ok, true)
  assert.equal(evaluatePods([pod('a', { created: fresh }), pod('b', { ready: false, created: fresh })], { expected: 2, sinceMs: since }).readiness.ok, false)
  const crash = evaluatePods([pod('a', { ready: false, restarts: 4, waiting: 'CrashLoopBackOff', created: fresh })], { expected: 1, sinceMs: since })
  assert.equal(crash.readiness.ok, false)
  assert.equal(crash.restarts.ok, false)
  assert.match(crash.restarts.detail, /CrashLoopBackOff detected/)
  assert.equal(evaluatePods([pod('old', { restarts: 9, created: '2025-12-01T00:00:00Z' })], { expected: 1, maxRestarts: 0, sinceMs: since }).restarts.ok, true, 'restarts of pods older than the deploy are ignored')
  assert.equal(evaluatePods([pod('a', { restarts: 2, created: fresh })], { expected: 1, maxRestarts: 1, sinceMs: since }).restarts.ok, false)
  assert.equal(evaluatePods([pod('a', { waiting: 'ImagePullBackOff', ready: false })], { expected: 1 }).readiness.ok, false)

  assert.equal(evaluateHttp([200, 200, 200, 200, 500], { minSuccessRate: 80 }).ok, true)
  assert.equal(evaluateHttp([200, 200, 200, 0, 500], { minSuccessRate: 80 }).ok, false)
  assert.equal(evaluateHttp([204, 204], { expectedStatus: 204, minSuccessRate: 100 }).ok, true)
  assert.equal(evaluateHttp([], {}).ok, false)

  assert.equal(prometheusValue({ status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [1, '0.02'] }] } }), 0.02)
  assert.equal(prometheusValue({ status: 'success', data: { resultType: 'scalar', result: [1, '7'] } }), 7)
  assert.equal(prometheusValue({ status: 'success', data: { resultType: 'vector', result: [] } }), null)
  assert.equal(prometheusValue({ status: 'success', data: { resultType: 'vector', result: [{ value: [1, 'NaN'] }] } }), null)
  assert.throws(() => prometheusValue({ status: 'error', error: 'parse error' }), /parse error/)
  assert.equal(compareMetric(0.02, '<', 0.05), true)
  assert.equal(compareMetric(0.05, '<', 0.05), false)
  assert.equal(compareMetric(0.05, '<=', 0.05), true)
  assert.equal(compareMetric(3, '==', 3), true)
  assert.throws(() => compareMetric(1, '!=', 1), /unknown comparison/)
})

// ─── Strategy flows with a fake cluster ──────────────────────────────────────

/** Fake kubectl/helm: `live` holds cluster objects, `pods(selector)` answers pod listings, applies are captured. */
function fakeCluster(t, { live = {}, pods = () => [pod('p1'), pod('p2'), pod('p3'), pod('p4')], helmRollback = 0 } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-progressive-'))
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }))
  const calls = []
  const applied = []
  const lines = []
  const exec = async (cmd, args) => {
    const a = cmd === 'kubectl' ? args.slice(2) : args
    calls.push([cmd, ...a])
    if (cmd === 'helm') {
      if (a[0] === 'version') return { code: 0, stdout: 'v3.16.0', stderr: '' }
      if (a[0] === 'get') return { code: 0, stdout: 'kind: Deployment\nmetadata:\n  name: app\n  namespace: web\n', stderr: '' }
      return { code: 1, stdout: '', stderr: 'unexpected' }
    }
    if (a[0] === 'get' && a[1] === 'pods') {
      const selector = Object.fromEntries(a.find(x => x.startsWith('--selector=')).slice(11).split(',').map(kv => kv.split('=')))
      return { code: 0, stdout: JSON.stringify({ items: pods(selector) }), stderr: '' }
    }
    if (a[0] === 'get') {
      const obj = live[`${a[1]}/${a[2]}`]
      return obj ? { code: 0, stdout: JSON.stringify(obj), stderr: '' } : { code: 1, stdout: '', stderr: `Error from server (NotFound): ${a[1]} "${a[2]}" not found` }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const runCommand = async (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === 'kubectl' && args.includes('apply')) {
      const file = args.at(-1)
      applied.push({ file: path.basename(file), objects: manifestObjects(fs.readFileSync(file, 'utf8')) })
    }
    if (cmd === 'helm' && args[0] === 'rollback') return { exitCode: helmRollback, durationMs: 1 }
    return { exitCode: 0, durationMs: 1 }
  }
  const run = (stage, extra = {}) => executeDeployStage({
    run: {}, stage: { name: 'deploy', type: 'deploy', environment: 'prod', manifest: MANIFEST, ...stage }, workDir,
    env: { K8S_IMAGE: 'reg/app:2' }, timeoutMs: 3600000, onLines: l => lines.push(...l), runCommand, exec,
    resolveTemplate: (s, env) => s.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? ''),
    resolveTarget: async () => ({ ok: true, environment: 'prod', cluster: 'k3d', kubeconfigPath: '/k/kc.yaml' }),
    sleep: async () => {}, ...extra,
  })
  return { calls, applied, lines, run }
}

const liveService = color => ({ kind: 'Service', metadata: { name: 'app', namespace: 'web' }, spec: { selector: { app: 'app', ...(color ? { [COLOR_LABEL]: color } : {}) } } })
const liveStable = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'app', namespace: 'web', uid: 'x' }, spec: { replicas: 4, selector: { matchLabels: { app: 'app' } }, template: { metadata: { labels: { app: 'app' } }, spec: { containers: [{ name: 'app', image: 'reg/app:1' }] } } } }

test('blue-green deploys the idle color, analyses it, switches the Service and scales the old color down', async t => {
  const fetched = []
  const cluster = fakeCluster(t, { live: { 'service/app': liveService('blue') } })
  const result = await cluster.run(
    { strategy: 'blue-green', blueGreen: { scaleDownDelay: '30s' }, analysis: { http: { url: 'http://app-preview.web.svc/healthz', probes: 3, interval: '1s' } } },
    { fetchImpl: async url => { fetched.push(url); return { status: 200 } } },
  )
  assert.equal(result.exitCode, 0, cluster.lines.join('\n'))
  assert.deepEqual(cluster.applied.map(a => a.file), ['.vyncicd-deploy-resources.yaml', '.vyncicd-deploy-green.yaml', '.vyncicd-deploy-service.yaml'])
  assert.deepEqual(cluster.applied[1].objects.map(o => o.metadata.name), ['app-green', 'app-preview'])
  assert.equal(cluster.applied[1].objects[0].spec.template.spec.containers[0].image, 'reg/app:2')
  assert.deepEqual(cluster.applied[2].objects[0].spec.selector, { app: 'app', [COLOR_LABEL]: 'green' })
  assert.ok(cluster.calls.some(c => c.join(' ') === 'kubectl scale deployment/app-blue --namespace=web --replicas=0'))
  assert.equal(fetched.length, 6, 'probes before the switch and after the scale-down delay')
  assert.equal(result.deployment.strategy, 'blue-green')
  assert.deepEqual(
    { outcome: result.deployment.progressive.outcome, color: result.deployment.progressive.color, previous: result.deployment.progressive.previousColor },
    { outcome: 'promoted', color: 'green', previous: 'blue' },
  )
  assert.ok(result.deployment.progressive.analysis.every(a => a.ok))
  assert.ok(cluster.lines.some(l => /\[analysis\] pre-switch · http: PASS/.test(l)))
})

test('blue-green never switches traffic when the new color fails analysis', async t => {
  const cluster = fakeCluster(t, {
    live: { 'service/app': liveService('green') },
    pods: sel => sel[COLOR_LABEL] === 'blue' ? [pod('b1', { ready: false, restarts: 5, waiting: 'CrashLoopBackOff' })] : [pod('g1')],
  })
  const result = await cluster.run({ strategy: 'blue-green' })
  assert.equal(result.exitCode, 1)
  assert.ok(!cluster.applied.some(a => a.file.endsWith('-service.yaml')), 'the Service selector was never changed')
  assert.ok(cluster.calls.some(c => c.join(' ') === 'kubectl scale deployment/app-blue --namespace=web --replicas=0'))
  assert.ok(!cluster.calls.some(c => c.join(' ').includes('deployment/app-green --namespace=web --replicas=0')), 'live color untouched')
  assert.equal(result.deployment.progressive.outcome, 'rolled_back')
  assert.match(result.deployment.progressive.reason, /never switched/)
  assert.deepEqual(result.deployment.images, ['reg/app:2'])
  assert.ok(cluster.lines.some(l => /\[analysis\] pre-switch · readiness: FAIL/.test(l)))
})

test('canary steps follow the replica ratio and roll back on a failing Prometheus check', async t => {
  const values = ['0.01', '0.2']
  const cluster = fakeCluster(t, { live: { 'deployment/app': liveStable } })
  const result = await cluster.run(
    {
      strategy: 'canary', canary: { steps: [{ weight: 20, pause: '30s' }, { weight: 50, pause: '1m' }] },
      analysis: { prometheus: { url: 'http://prom:9090', query: 'error_rate{env="{{env}}"}', comparison: '<', threshold: 0.05 } },
    },
    { fetchImpl: async url => { assert.match(decodeURIComponent(url), /error_rate\{env="prod"\}/); return { ok: true, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [{ value: [1, values.shift()] }] } }) } } },
  )
  assert.equal(result.exitCode, 1)
  const canaries = cluster.applied.filter(a => a.file.includes('canary'))
  assert.deepEqual(canaries.map(a => a.objects[0].spec.replicas), [1, 4])
  assert.ok(!cluster.applied.some(a => a.file.includes('promote')), 'stable never received the new spec')
  assert.ok(cluster.calls.some(c => c.join(' ').startsWith('kubectl delete deployment app-canary --namespace=web')))
  const p = result.deployment.progressive
  assert.equal(p.outcome, 'rolled_back')
  assert.deepEqual(p.steps.map(s => [s.weight, s.effectiveWeight, s.status]), [[20, 20, 'passed'], [50, 50, 'failed']])
  assert.ok(p.analysis.some(a => a.check === 'prometheus' && !a.ok && /value 0.2 < 0.05 is false/.test(a.detail)))
})

test('canary promotion applies the new spec to stable and removes the canary', async t => {
  const cluster = fakeCluster(t, { live: { 'deployment/app': liveStable } })
  const result = await cluster.run({ strategy: 'canary', canary: { steps: [{ weight: 25 }] } })
  assert.equal(result.exitCode, 0, cluster.lines.join('\n'))
  const promote = cluster.applied.find(a => a.file.includes('promote'))
  assert.deepEqual(promote.objects.map(o => `${o.kind}/${o.metadata.name}`), ['Deployment/app', 'Service/app'])
  assert.ok(cluster.calls.some(c => c.join(' ').startsWith('kubectl delete deployment app-canary')))
  assert.equal(result.deployment.progressive.outcome, 'promoted')
  assert.equal(result.deployment.progressive.steps[0].status, 'passed')
})

test('rolling deploys with analysis roll back automatically (kubectl re-apply, helm rollback)', async t => {
  const crash = () => [pod('a', { ready: false, restarts: 3, waiting: 'CrashLoopBackOff' })]
  const cluster = fakeCluster(t, { live: { 'deployment/app': liveStable }, pods: crash })
  const result = await cluster.run({ analysis: { maxRestarts: 0 } })
  assert.equal(result.exitCode, 1)
  assert.equal(cluster.applied[0].file, 'deploy.yaml', 'the manifest is applied as before')
  const rollback = cluster.applied.find(a => a.file.includes('rollback'))
  assert.equal(rollback.objects[0].spec.template.spec.containers[0].image, 'reg/app:1')
  assert.equal(rollback.objects[0].metadata.uid, undefined)
  assert.equal(result.deployment.progressive.outcome, 'rolled_back')
  assert.equal(result.deployment.strategy, 'rolling')

  const helm = fakeCluster(t, { live: { 'deployment/app': liveStable }, pods: crash })
  const helmStage = { deployTool: 'helm', chart: 'oci://reg/charts/app', chartVersion: '1.0.0', release: 'app-{{env}}', namespace: 'web', analysis: {} }
  const healthy = await fakeCluster(t, { live: { 'deployment/app': liveStable } }).run({ ...helmStage, manifest: undefined })
  assert.equal(healthy.exitCode, 0, 'empty analysis keeps the plain rolling behaviour')
  const failed = await helm.run({ ...helmStage, manifest: undefined, analysis: { maxRestarts: 0 } })
  assert.equal(failed.exitCode, 1)
  const rb = helm.calls.find(c => c[0] === 'helm' && c[1] === 'rollback')
  assert.deepEqual(rb.slice(0, 3), ['helm', 'rollback', 'app-prod'])
  assert.ok(rb.includes('--wait'))
  assert.equal(failed.deployment.progressive.outcome, 'rolled_back')

  // Without analysis nothing changes: no snapshot, no pod checks, no rollback.
  const plain = fakeCluster(t, { live: { 'deployment/app': liveStable }, pods: crash })
  const plainResult = await plain.run({})
  assert.equal(plainResult.exitCode, 0)
  assert.equal(plainResult.deployment.progressive, undefined)
  assert.equal(plain.applied.length, 1)
})

// ─── Validation ──────────────────────────────────────────────────────────────

test('strategy validation rejects helm/kustomize blue-green/canary and malformed steps or analysis', () => {
  const { deployDefinitionProblems, normalizeDeployFields, pickDeployFields } = loadRoute('src/lib/deploy-spec.ts', {})
  const base = { name: 'deploy', type: 'deploy', environment: 'prod', manifest: 'kind: Deployment' }
  assert.deepEqual(deployDefinitionProblems({ ...base, strategy: 'canary', canary: { steps: [{ weight: 20, pause: '60s' }, { weight: 50, pause: 120 }] } }), [])
  assert.deepEqual(deployDefinitionProblems({ ...base, strategy: 'blue-green' }), [])
  const helm = deployDefinitionProblems({ name: 'deploy', deployTool: 'helm', chart: 'c', release: 'r', strategy: 'canary', canary: { steps: [{ weight: 20 }] } })
  assert.ok(helm.some(p => /only supported for kubectl manifest deploys/.test(p)), helm.join('\n'))
  const kust = deployDefinitionProblems({ name: 'deploy', deployTool: 'kustomize', overlay: 'k8s', strategy: 'blue-green' })
  assert.ok(kust.some(p => /only supported for kubectl/.test(p)))
  assert.deepEqual(deployDefinitionProblems({ name: 'deploy', deployTool: 'helm', chart: 'c', release: 'r', analysis: { maxRestarts: 0 } }), [], 'rolling + analysis is fine for helm')

  const problems = deployDefinitionProblems({ ...base, strategy: 'canary', canary: { steps: [{ weight: 50 }, { weight: 20, pause: 'soon' }, { weight: 95 }] } })
  assert.ok(problems.some(p => /steps\[2\]\.weight must be greater/.test(p)))
  assert.ok(problems.some(p => /steps\[2\]\.pause must be a duration/.test(p)))
  assert.ok(problems.some(p => /steps\[3\]\.weight must be a whole percentage from 1 to 90/.test(p)))
  assert.ok(deployDefinitionProblems({ ...base, strategy: 'canary' }).some(p => /need a "canary" mapping/.test(p)))
  assert.ok(deployDefinitionProblems({ ...base, strategy: 'linear' }).some(p => /Unknown deploy strategy/.test(p)))
  assert.ok(deployDefinitionProblems({ ...base, canary: { steps: [{ weight: 10 }] } }).some(p => /need strategy: canary/.test(p)))
  const analysis = deployDefinitionProblems({ ...base, analysis: { http: { url: 'ftp://x' }, prometheus: { url: 'http://p', query: 'up', comparison: '!=', threshold: 'x' }, extra: 1 } })
  assert.ok(analysis.some(p => /analysis\.http\.url must start with http/.test(p)))
  assert.ok(analysis.some(p => /comparison must be one of/.test(p)))
  assert.ok(analysis.some(p => /threshold must be a number/.test(p)))
  assert.ok(analysis.some(p => /Unknown analysis key "extra"/.test(p)))

  const normalized = normalizeDeployFields({ ...base, strategy: 'rolling', analysis: {} })
  assert.equal(normalized.strategy, undefined)
  assert.equal(normalized.analysis, undefined)
  const picked = pickDeployFields({ ...base, strategy: 'canary', canary: { steps: [{ weight: 20 }] }, analysis: { maxRestarts: 2 } })
  assert.deepEqual({ s: picked.strategy, c: picked.canary, a: picked.analysis }, { s: 'canary', c: { steps: [{ weight: 20 }] }, a: { maxRestarts: 2 } }, 'promotions and rollbacks keep the strategy')
})

test('.vyncicd.yml accepts strategy, canary and analysis blocks and reports problems', () => {
  const { parsePipelineYaml } = loadRoute('src/lib/pipeline-spec.ts', {})
  const ok = parsePipelineYaml(`stages:
  - name: deploy
    type: deploy
    environment: prod
    manifest: |
      kind: Deployment
    strategy: canary
    canary:
      steps:
        - { weight: 20, pause: 60s }
        - { weight: 50, pause: 2m }
    analysis:
      maxRestarts: 0
      http: { url: "https://app.example.com/healthz", minSuccessRate: 99 }
`)
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  const stage = ok.stages[0]
  assert.equal(stage.strategy, 'canary')
  assert.deepEqual(stage.canary.steps, [{ weight: 20, pause: '60s' }, { weight: 50, pause: '2m' }])
  assert.equal(stage.analysis.http.minSuccessRate, 99)

  const bad = parsePipelineYaml(`stages:
  - name: deploy
    type: deploy
    environment: prod
    deployTool: helm
    chart: ./chart
    release: app
    strategy: blue-green
`)
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some(e => /only supported for kubectl/.test(e.message)), JSON.stringify(bad.errors))
})

// ─── Deployment record and DORA ──────────────────────────────────────────────

test('an auto-rolled-back progressive deploy is recorded as a rolled_back deployment and counts as a DORA failure', async () => {
  const state = {
    audits: [],
    deployments: [],
    runs: [{
      id: 'r1', pipelineId: 'p1', pipelineName: 'app', repoFullName: 'acme/app', branch: 'main', commit: 'abcdef1', commitSha: 'a'.repeat(40), author: 'Dev', status: 'running', startedAt: '2026-01-01T00:00:00Z',
      stages: [{ name: 'deploy', type: 'deploy', environment: 'prod', status: 'running', strategy: 'canary', manifest: 'kind: Deployment', canary: { steps: [{ weight: 20 }, { weight: 50 }] } }],
    }],
  }
  let n = 0
  const mocks = {
    '@/lib/data-store': {
      loadRuns: () => state.runs,
      updateRun: (id, patch) => { const r = state.runs.find(x => x.id === id); Object.assign(r, patch); return r },
      loadPipelines: () => [],
      savePipelines() {},
      loadEnvironments: () => [{ name: 'prod', type: 'production' }],
      addDeployment: d => { const dep = { ...d, id: `dep-${++n}` }; state.deployments.unshift(dep); return dep },
      updateDeployment() {},
    },
    '@/lib/audit-store': { recordAuditBestEffort: (...args) => state.audits.push(args.slice(0, 4)) },
    '@/lib/server-secrets': { runnerTokenValid: token => token === 'runner' },
    '@/lib/oncall-store': { createIncident() {}, loadIncidents: () => [] },
    '@/lib/settings-store': { getSettings: () => ({}) },
    '@/lib/notifier': new Proxy({}, { get: () => async () => {} }),
  }
  const route = loadRoute('src/app/api/runs/[id]/stage/route.ts', mocks)
  const progressive = {
    strategy: 'canary', outcome: 'rolled_back', reason: 'step 2/2 (50%) failed analysis; canary removed, stable untouched', totalSteps: 2,
    steps: [
      { index: 1, weight: 20, effectiveWeight: 20, canaryReplicas: 1, stableReplicas: 4, status: 'passed', at: '2026-01-01T00:01:00Z' },
      { index: 2, weight: 50, status: 'failed', at: '2026-01-01T00:03:00Z' },
      { index: 99, weight: 50, status: 'weird' },
    ],
    analysis: [{ phase: 'step 2/2 (50%)', check: 'prometheus', ok: false, detail: 'value 0.2 < 0.05 is false', at: '2026-01-01T00:03:00Z' }, { check: 'bogus', ok: true }],
  }
  const res = await route.POST(new Request('http://localhost/api/runs/r1/stage', {
    method: 'POST', headers: { 'x-runner-token': 'runner' },
    body: JSON.stringify({ stage: 'deploy', status: 'failed', deployment: { tool: 'kubectl', source: 'manifest:deploy', images: ['reg/app:2'], imageDigests: [], strategy: 'canary', progressive } }),
  }), { params: Promise.resolve({ id: 'r1' }) })
  assert.equal(res.status, 200)
  assert.equal(state.deployments.length, 1)
  const dep = state.deployments[0]
  assert.deepEqual(
    { status: dep.status, rolledBack: dep.rolledBack, gate: dep.healthGatePassed, strategy: dep.strategy, canaryPct: dep.canaryPct, origin: dep.origin },
    { status: 'rolled_back', rolledBack: true, gate: false, strategy: 'canary', canaryPct: 20, origin: 'deploy' },
  )
  assert.match(dep.rollbackReason, /^Automatic rollback: step 2\/2/)
  assert.equal(dep.progressive.steps.length, 2, 'malformed steps are dropped')
  assert.equal(dep.progressive.analysis.length, 1, 'malformed checks are dropped')
  assert.ok(state.audits.some(a => a[1] === 'deployment.progressive'))

  const { computeDeploymentDora } = loadRoute('src/lib/dora.ts', {})
  const dora = computeDeploymentDora({
    deployments: [{ ...dep, deployedAt: '2026-01-01T00:05:00Z' }, { ...dep, id: 'ok', status: 'healthy', rolledBack: false, deployedAt: '2026-01-01T01:00:00Z' }],
    runs: state.runs, environments: [{ name: 'prod', type: 'production' }], now: Date.parse('2026-01-02T00:00:00Z'),
  })
  assert.equal(dora.changeFailureRate, 50)

  // A failed non-progressive deploy still creates no record.
  state.runs[0].stages[0].status = 'running'
  await route.POST(new Request('http://localhost/api/runs/r1/stage', {
    method: 'POST', headers: { 'x-runner-token': 'runner' }, body: JSON.stringify({ stage: 'deploy', status: 'failed', deployment: { tool: 'kubectl', images: [], imageDigests: [] } }),
  }), { params: Promise.resolve({ id: 'r1' }) })
  assert.equal(state.deployments.length, 1)
})
