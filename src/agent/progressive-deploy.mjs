import { writeFileSync } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

/**
 * Progressive delivery for kubectl manifest deploys, without a service mesh:
 *  - blue-green: the manifest's Deployment runs as <name>-blue / <name>-green; the Service selector is switched to the
 *    new color only after analysis passed. The previous color keeps running for `scaleDownDelay` while the new color is
 *    watched (failure switches the selector back), then it is scaled to 0.
 *  - canary: a <name>-canary Deployment runs next to the untouched stable Deployment behind the same Service selector;
 *    the traffic share follows the replica ratio (or an NGINX canary ingress weight when `canary.ingress` is set).
 *    Each step is analysed; success re-applies the manifest (stable gets the new spec) and removes the canary,
 *    failure removes the canary.
 * Analysis (also usable after plain rolling deploys): rollout/pod readiness, restart/CrashLoop detection, optional HTTP
 * probes and an optional Prometheus query. Every check result is logged and recorded on the deployment.
 */

export const COLOR_LABEL = 'vyncicd.io/color'
export const TRACK_LABEL = 'vyncicd.io/track'
export const CANARY_OF_LABEL = 'vyncicd.io/canary-of'
export const STRATEGIES = ['rolling', 'blue-green', 'canary']
const NGINX = 'nginx.ingress.kubernetes.io'
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DURATION_RE = /^(\d{1,5})\s*(s|m|h)?$/
const BAD_WAITING = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'InvalidImageName', 'RunContainerError'])
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet'])
const MAX_RECORDED_CHECKS = 100
const WATCH_INTERVAL_SECONDS = 15
const COMPARE = {
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  '==': (a, b) => a === b,
}

export class ProgressiveError extends Error {}

/** Seconds of a duration (number of seconds or "90s" / "5m" / "1h"); `fallback` when absent or malformed. */
export function durationSeconds(value, fallback = 0) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : fallback
  if (typeof value !== 'string') return fallback
  const m = value.trim().match(DURATION_RE)
  if (!m) return fallback
  return Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1)
}

const clone = v => JSON.parse(JSON.stringify(v))
const sub = (value, environment) => typeof value === 'string' ? value.replace(/\{\{\s*env\s*\}\}/g, environment ?? '').trim() : value

/** All Kubernetes objects of a multi-document manifest (List items flattened). */
export function manifestObjects(text) {
  const objects = []
  for (const doc of YAML.parseAllDocuments(String(text ?? ''))) {
    if (doc.errors?.length) throw new ProgressiveError(`manifest is not valid YAML: ${doc.errors[0].message.split('\n')[0]}`)
    const obj = doc.toJS()
    if (obj?.kind === 'List' && Array.isArray(obj.items)) objects.push(...obj.items)
    else if (obj && typeof obj === 'object') objects.push(obj)
  }
  return objects
}

function subset(selector, labels) {
  return Object.entries(selector ?? {}).every(([k, v]) => labels?.[k] === v)
}

/** The Deployment (and Service) a progressive strategy operates on, plus the other objects of the manifest. */
export function selectTargets(objects, { deployment, service } = {}, { requireService = false, block = 'strategy' } = {}) {
  const deployments = objects.filter(o => o?.kind === 'Deployment')
  let dep
  if (deployment) {
    dep = deployments.find(d => d.metadata?.name === deployment)
    if (!dep) throw new ProgressiveError(`Deployment "${deployment}" (${block}.deployment) is not in the manifest`)
  } else {
    if (deployments.length !== 1) throw new ProgressiveError(`the manifest must contain exactly one Deployment (found ${deployments.length}); set ${block}.deployment`)
    dep = deployments[0]
  }
  const name = dep.metadata?.name
  if (!K8S_NAME_RE.test(name ?? '') || name.length > 56) throw new ProgressiveError(`Deployment name "${name}" must be a DNS label of at most 56 characters`)
  const matchLabels = dep.spec?.selector?.matchLabels
  if (!matchLabels || typeof matchLabels !== 'object' || !Object.keys(matchLabels).length || dep.spec?.selector?.matchExpressions?.length) {
    throw new ProgressiveError(`Deployment "${name}" needs spec.selector.matchLabels (matchExpressions are not supported)`)
  }
  const podLabels = dep.spec?.template?.metadata?.labels ?? {}
  if (!subset(matchLabels, podLabels)) throw new ProgressiveError(`Deployment "${name}" pod template labels do not match its selector`)

  const services = objects.filter(o => o?.kind === 'Service')
  let svc
  if (service) {
    svc = services.find(s => s.metadata?.name === service)
    if (!svc) throw new ProgressiveError(`Service "${service}" (${block}.service) is not in the manifest`)
  } else {
    svc = services.find(s => s.spec?.selector && Object.keys(s.spec.selector).length && subset(s.spec.selector, podLabels))
  }
  if (svc) {
    const sel = svc.spec?.selector
    if (!sel || !Object.keys(sel).length || !subset(sel, podLabels)) {
      throw new ProgressiveError(`Service "${svc.metadata?.name}" must select the pods of Deployment "${name}" with spec.selector`)
    }
    if (!K8S_NAME_RE.test(svc.metadata?.name ?? '') || svc.metadata.name.length > 54) throw new ProgressiveError(`Service name "${svc.metadata?.name}" must be a DNS label of at most 54 characters`)
  }
  if (requireService && !svc) throw new ProgressiveError(`the manifest needs a Service selecting the pods of Deployment "${name}" (or set ${block}.service)`)
  const namespace = typeof dep.metadata?.namespace === 'string' ? dep.metadata.namespace : undefined
  return { deployment: dep, service: svc, others: objects.filter(o => o !== dep && o !== svc), namespace }
}

/** Copy of the Deployment as `<name>-<color>`, with the color label added to its selector and pods. */
export function colorDeployment(dep, color) {
  const d = clone(dep)
  const name = dep.metadata.name
  d.metadata = { ...d.metadata, name: `${name}-${color}`, labels: { ...(d.metadata.labels ?? {}), [COLOR_LABEL]: color } }
  d.spec.selector = { matchLabels: { ...dep.spec.selector.matchLabels, [COLOR_LABEL]: color } }
  d.spec.template.metadata = { ...d.spec.template.metadata, labels: { ...(dep.spec.template.metadata?.labels ?? {}), [COLOR_LABEL]: color } }
  return d
}

/** The color to deploy next: the other one than the live Service selects ("blue" first). */
export function nextColor(liveColor) {
  return liveColor === 'blue' ? 'green' : 'blue'
}

export function serviceWithSelector(svc, selector) {
  const s = clone(svc)
  s.spec = { ...s.spec, selector }
  return s
}

function derivedService(svc, name, selector, extraLabels) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      ...(svc.metadata?.namespace ? { namespace: svc.metadata.namespace } : {}),
      labels: { ...(svc.metadata?.labels ?? {}), ...extraLabels },
    },
    spec: {
      type: 'ClusterIP',
      selector,
      ports: (svc.spec?.ports ?? []).map(({ nodePort: _nodePort, ...p }) => p),
    },
  }
}

/** `<service>-preview`: reaches the new color before traffic is switched (use it in analysis.http.url). */
export function previewService(svc, color) {
  return derivedService(svc, `${svc.metadata.name}-preview`, { ...svc.spec.selector, [COLOR_LABEL]: color }, { [COLOR_LABEL]: color })
}

/**
 * Canary/stable replicas for a traffic weight. Replica mode keeps the stable replicas and adds canary pods, so the
 * achievable share is canary / (stable + canary) — precision depends on the replica count. Ingress mode routes by the
 * NGINX canary-weight annotation, so the canary only needs enough replicas for its share.
 */
export function canaryReplicaPlan(stableReplicas, weight, ingressMode = false) {
  const stable = Math.max(1, Number.isInteger(stableReplicas) ? stableReplicas : 1)
  if (ingressMode) return { canary: Math.max(1, Math.ceil(stable * weight / 100)), stable, effectiveWeight: weight }
  const canary = Math.max(1, Math.round(stable * weight / (100 - weight)))
  return { canary, stable, effectiveWeight: Math.round(canary / (stable + canary) * 1000) / 10 }
}

/** `<name>-canary` Deployment. In ingress mode its pods drop the Service's selector labels so only the canary Service reaches them. */
export function canaryDeployment(dep, replicas, { ingressMode = false, serviceSelector = {} } = {}) {
  const d = clone(dep)
  const name = dep.metadata.name
  const podLabels = dep.spec.template.metadata?.labels ?? {}
  let selector
  let labels
  if (ingressMode) {
    selector = { [CANARY_OF_LABEL]: name, [TRACK_LABEL]: 'canary' }
    labels = { ...Object.fromEntries(Object.entries(podLabels).filter(([k]) => !(k in serviceSelector))), ...selector }
  } else {
    selector = { ...dep.spec.selector.matchLabels, [TRACK_LABEL]: 'canary' }
    labels = { ...podLabels, [TRACK_LABEL]: 'canary' }
  }
  d.metadata = { ...d.metadata, name: `${name}-canary`, labels: { ...(d.metadata.labels ?? {}), [TRACK_LABEL]: 'canary', [CANARY_OF_LABEL]: name } }
  d.spec.replicas = replicas
  d.spec.selector = { matchLabels: selector }
  d.spec.template.metadata = { ...d.spec.template.metadata, labels }
  return d
}

export function canaryService(svc, deploymentName) {
  return derivedService(svc, `${svc.metadata.name}-canary`, { [CANARY_OF_LABEL]: deploymentName, [TRACK_LABEL]: 'canary' }, { [TRACK_LABEL]: 'canary' })
}

/** `<ingress>-canary`: copy of the live NGINX ingress routing `weight`% to the canary Service. */
export function canaryIngress(liveIngress, serviceName, canaryServiceName, weight) {
  const meta = liveIngress.metadata ?? {}
  const annotations = Object.fromEntries(Object.entries(meta.annotations ?? {})
    .filter(([k]) => k !== 'kubectl.kubernetes.io/last-applied-configuration' && !k.startsWith(`${NGINX}/canary`)))
  const spec = clone(liveIngress.spec ?? {})
  const rewrite = backend => {
    if (backend?.service?.name === serviceName) backend.service.name = canaryServiceName
    if (backend?.serviceName === serviceName) backend.serviceName = canaryServiceName
  }
  rewrite(spec.defaultBackend)
  rewrite(spec.backend)
  for (const rule of spec.rules ?? []) for (const p of rule?.http?.paths ?? []) rewrite(p?.backend)
  return {
    apiVersion: liveIngress.apiVersion ?? 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: `${meta.name}-canary`,
      ...(meta.namespace ? { namespace: meta.namespace } : {}),
      labels: { ...(meta.labels ?? {}), [TRACK_LABEL]: 'canary' },
      annotations: { ...annotations, [`${NGINX}/canary`]: 'true', [`${NGINX}/canary-weight`]: String(weight) },
    },
    spec,
  }
}

/** Live object reduced to what is needed to re-apply it (previous-manifest rollback). */
export function reapplyable(live) {
  const meta = live.metadata ?? {}
  const annotations = Object.fromEntries(Object.entries(meta.annotations ?? {})
    .filter(([k]) => k !== 'kubectl.kubernetes.io/last-applied-configuration' && k !== 'deployment.kubernetes.io/revision'))
  return {
    apiVersion: live.apiVersion,
    kind: live.kind,
    metadata: {
      name: meta.name,
      ...(meta.namespace ? { namespace: meta.namespace } : {}),
      ...(meta.labels ? { labels: meta.labels } : {}),
      ...(Object.keys(annotations).length ? { annotations } : {}),
    },
    spec: live.spec,
  }
}

function podReady(pod) {
  return (pod?.status?.conditions ?? []).some(c => c?.type === 'Ready' && c?.status === 'True')
}

/** Readiness and restart verdicts for the pods of an analysed workload. Restarts count only pods created since `sinceMs`. */
export function evaluatePods(pods, { expected = 1, maxRestarts = 1, sinceMs } = {}) {
  const active = (pods ?? []).filter(p => !p?.metadata?.deletionTimestamp)
  const ready = active.filter(podReady).length
  const bad = []
  let restarts = 0
  for (const pod of active) {
    const created = Date.parse(pod?.metadata?.creationTimestamp ?? '')
    const counted = sinceMs === undefined || !Number.isFinite(created) || created >= sinceMs
    for (const cs of [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])]) {
      const reason = cs?.state?.waiting?.reason
      if (reason && BAD_WAITING.has(reason)) bad.push(`${pod.metadata?.name ?? 'pod'}: ${reason}`)
      if (counted) restarts += Number(cs?.restartCount) || 0
    }
  }
  const crashLoop = bad.some(b => b.endsWith('CrashLoopBackOff'))
  return {
    readiness: {
      ok: !bad.length && ready >= expected,
      detail: `${ready}/${expected} pod(s) ready${bad.length ? `; ${bad.slice(0, 3).join(', ')}` : ''}`,
    },
    restarts: {
      ok: restarts <= maxRestarts && !crashLoop,
      detail: `${restarts} container restart(s) (max ${maxRestarts})${crashLoop ? '; CrashLoopBackOff detected' : ''}`,
    },
  }
}

/** HTTP verdict: share of probes answering the expected status. Errors count as failed probes. */
export function evaluateHttp(statuses, { expectedStatus = 200, minSuccessRate = 95 } = {}) {
  const total = statuses.length
  const ok = statuses.filter(s => s === expectedStatus).length
  const rate = total ? Math.round(ok / total * 1000) / 10 : 0
  return { ok: total > 0 && rate >= minSuccessRate, detail: `${ok}/${total} probes returned ${expectedStatus} (${rate}%, min ${minSuccessRate}%)` }
}

/** First sample of a Prometheus instant-query response, or null when it has no data. */
export function prometheusValue(body) {
  if (body?.status !== 'success') throw new ProgressiveError(`Prometheus query failed: ${body?.error ?? 'unexpected response'}`)
  const data = body.data ?? {}
  let raw
  if (data.resultType === 'scalar') raw = data.result?.[1]
  else if (data.resultType === 'vector') raw = data.result?.[0]?.value?.[1]
  else if (data.resultType === 'matrix') raw = data.result?.[0]?.values?.at(-1)?.[1]
  const value = raw === undefined ? NaN : Number.parseFloat(raw)
  return Number.isFinite(value) ? value : null
}

export function compareMetric(value, comparison, threshold) {
  const fn = COMPARE[comparison]
  if (!fn) throw new ProgressiveError(`unknown comparison "${comparison}"`)
  return fn(value, threshold)
}

function safeUrl(u) {
  try { const url = new URL(u); return `${url.origin}${url.pathname}` } catch { return '(invalid url)' }
}

function firstLine(text) {
  return String(text ?? '').trim().split('\n')[0]?.slice(0, 300) ?? ''
}

// ─── Runtime context ──────────────────────────────────────────────────────────

/**
 * Shared state of one deploy stage: command helpers bound to the cluster, the analysis settings and the record that is
 * reported on the Deployment.
 */
export function createProgressiveContext({
  stage, environment, kubeArgs, exec, runCommand, onLines, env, workDir, timeoutMs,
  resolveTemplate = s => s, sleep, fetchImpl, now = () => Date.now(),
}) {
  const analysis = stage.analysis ?? {}
  const started = now()
  return {
    stage, environment, kubeArgs, exec, runCommand, onLines, env, workDir, resolveTemplate, now,
    sleep: sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    fetch: fetchImpl ?? globalThis.fetch,
    startedAt: started,
    deadline: started + Math.max(1000, timeoutMs ?? 0),
    analysis,
    maxRestarts: Number.isInteger(analysis.maxRestarts) ? analysis.maxRestarts : 1,
    readinessSeconds: durationSeconds(analysis.readinessTimeout, 300),
    record: { strategy: stage.strategy ?? 'rolling', analysis: [] },
    applied: 0,
  }
}

const nsArgs = ns => ns && K8S_NAME_RE.test(ns) ? [`--namespace=${ns}`] : []

async function kubectl(ctx, args) {
  return ctx.exec('kubectl', [...ctx.kubeArgs, ...args], { env: ctx.env })
}

async function getJson(ctx, kind, name, ns) {
  const res = await kubectl(ctx, ['get', kind, name, ...nsArgs(ns), '-o', 'json'])
  if (res.code !== 0) {
    if (/NotFound|not found/i.test(res.stderr ?? '')) return null
    throw new ProgressiveError(`kubectl get ${kind}/${name} failed: ${firstLine(res.stderr || res.stdout)}`)
  }
  try { return JSON.parse(res.stdout) } catch { throw new ProgressiveError(`kubectl get ${kind}/${name} returned invalid JSON`) }
}

async function apply(ctx, objects, suffix) {
  if (!objects.length) return
  const file = path.join(ctx.workDir, `.vyncicd-${String(ctx.stage.name).replace(/[^A-Za-z0-9_.-]/g, '_')}-${suffix}.yaml`)
  writeFileSync(file, objects.map(o => YAML.stringify(o)).join('---\n'), 'utf8')
  const res = await ctx.runCommand('kubectl', [...ctx.kubeArgs, 'apply', '-f', file], { cwd: ctx.workDir, env: ctx.env }, ctx.onLines, 120000)
  ctx.applied++
  if (res.exitCode !== 0) throw new ProgressiveError(`kubectl apply (${suffix}) failed with exit code ${res.exitCode}`)
}

async function scale(ctx, name, ns, replicas) {
  const res = await kubectl(ctx, ['scale', `deployment/${name}`, ...nsArgs(ns), `--replicas=${replicas}`])
  ctx.onLines([res.code === 0 ? `[deploy] scaled deployment/${name} to ${replicas}` : `[deploy] could not scale deployment/${name}: ${firstLine(res.stderr)}`])
  return res.code === 0
}

async function remove(ctx, kind, name, ns) {
  const res = await kubectl(ctx, ['delete', kind, name, ...nsArgs(ns), '--ignore-not-found=true', '--wait=false'])
  ctx.onLines([res.code === 0 ? `[deploy] removed ${kind}/${name}` : `[deploy] could not remove ${kind}/${name}: ${firstLine(res.stderr)}`])
  return res.code === 0
}

function remainingSeconds(ctx) {
  return Math.max(0, Math.floor((ctx.deadline - ctx.now()) / 1000))
}

function ensureTime(ctx, seconds, what) {
  if (ctx.now() + seconds * 1000 > ctx.deadline) {
    throw new ProgressiveError(`${what} (${seconds}s) would exceed the stage timeout; raise the stage's timeoutMinutes`)
  }
}

function recordCheck(ctx, phase, check, ok, detail) {
  const entry = { phase, check, ok, detail: String(detail).slice(0, 300), at: new Date(ctx.now()).toISOString() }
  if (ctx.record.analysis.length < MAX_RECORDED_CHECKS) ctx.record.analysis.push(entry)
  ctx.onLines([`[analysis] ${phase} · ${check}: ${ok ? 'PASS' : 'FAIL'} — ${entry.detail}`])
  return ok
}

function analysisEnv(ctx, target, phase) {
  return {
    ...ctx.env,
    VYNCICD_STRATEGY: ctx.record.strategy,
    VYNCICD_ANALYSIS_PHASE: phase,
    VYNCICD_ANALYSIS_TARGET: target?.name ?? '',
    VYNCICD_ANALYSIS_NAMESPACE: target?.namespace ?? '',
  }
}

/** Readiness (optionally waiting for the rollout) and restart checks of one workload. */
async function checkWorkload(ctx, phase, target, { waitRollout = true } = {}) {
  const kind = target.kind ?? 'deployment'
  if (waitRollout) {
    const seconds = Math.max(5, Math.min(ctx.readinessSeconds, remainingSeconds(ctx)))
    const res = await kubectl(ctx, ['rollout', 'status', `${kind}/${target.name}`, ...nsArgs(target.namespace), `--timeout=${seconds}s`])
    if (res.code !== 0) return recordCheck(ctx, phase, 'readiness', false, `${kind}/${target.name} not ready within ${seconds}s: ${firstLine(res.stderr || res.stdout)}`)
  }
  const selector = Object.entries(target.selector ?? {}).map(([k, v]) => `${k}=${v}`).join(',')
  const res = await kubectl(ctx, ['get', 'pods', ...nsArgs(target.namespace), `--selector=${selector}`, '-o', 'json'])
  let pods = []
  try { pods = res.code === 0 ? JSON.parse(res.stdout).items ?? [] : null } catch { pods = null }
  if (!pods) return recordCheck(ctx, phase, 'readiness', false, `could not list pods of ${kind}/${target.name}: ${firstLine(res.stderr)}`)
  const verdict = evaluatePods(pods, { expected: target.expected ?? 1, maxRestarts: ctx.maxRestarts, sinceMs: ctx.startedAt - 60000 })
  const ready = recordCheck(ctx, phase, 'readiness', verdict.readiness.ok, `${kind}/${target.name}: ${verdict.readiness.detail}`)
  const restarts = recordCheck(ctx, phase, 'restarts', verdict.restarts.ok, `${kind}/${target.name}: ${verdict.restarts.detail}`)
  return ready && restarts
}

async function checkHttp(ctx, phase, target) {
  const spec = ctx.analysis.http
  const url = ctx.resolveTemplate(sub(spec.url, ctx.environment), analysisEnv(ctx, target, phase))
  const probes = Number.isInteger(spec.probes) ? spec.probes : 10
  const interval = durationSeconds(spec.interval, 2)
  const expectedStatus = Number.isInteger(spec.expectedStatus) ? spec.expectedStatus : 200
  const minSuccessRate = typeof spec.minSuccessRate === 'number' ? spec.minSuccessRate : 95
  if (!/^https?:\/\//.test(url)) return recordCheck(ctx, phase, 'http', false, 'analysis.http.url does not resolve to an http(s) URL')
  ensureTime(ctx, probes * interval, 'HTTP analysis')
  const statuses = []
  for (let i = 0; i < probes; i++) {
    if (i > 0 && interval > 0) await ctx.sleep(interval * 1000)
    try {
      const res = await ctx.fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) })
      statuses.push(res.status)
    } catch {
      statuses.push(0)
    }
  }
  const verdict = evaluateHttp(statuses, { expectedStatus, minSuccessRate })
  return recordCheck(ctx, phase, 'http', verdict.ok, `${safeUrl(url)}: ${verdict.detail}`)
}

async function checkPrometheus(ctx, phase, target) {
  const spec = ctx.analysis.prometheus
  const env = analysisEnv(ctx, target, phase)
  const base = ctx.resolveTemplate(sub(spec.url, ctx.environment), env).replace(/\/+$/, '')
  const query = ctx.resolveTemplate(sub(spec.query, ctx.environment), env)
  if (!/^https?:\/\//.test(base)) return recordCheck(ctx, phase, 'prometheus', false, 'analysis.prometheus.url does not resolve to an http(s) URL')
  let value
  try {
    const res = await ctx.fetch(`${base}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) return recordCheck(ctx, phase, 'prometheus', false, `${safeUrl(base)} answered HTTP ${res.status}`)
    value = prometheusValue(await res.json())
  } catch (err) {
    return recordCheck(ctx, phase, 'prometheus', false, `query failed: ${err.message}`)
  }
  if (value === null) {
    return recordCheck(ctx, phase, 'prometheus', spec.allowNoData === true, `query returned no data${spec.allowNoData === true ? ' (allowed)' : ''}`)
  }
  const ok = compareMetric(value, spec.comparison, spec.threshold)
  return recordCheck(ctx, phase, 'prometheus', ok, `value ${value} ${spec.comparison} ${spec.threshold} is ${ok}`)
}

/** HTTP and Prometheus checks (when configured). */
async function checkExternal(ctx, phase, target) {
  let ok = true
  if (ctx.analysis.http?.url) ok = await checkHttp(ctx, phase, target) && ok
  if (ctx.analysis.prometheus?.query) ok = await checkPrometheus(ctx, phase, target) && ok
  return ok
}

/** Full analysis of one workload: readiness, restarts, then HTTP/Prometheus. Stops at the first failing group. */
export async function analyse(ctx, phase, target, { waitRollout = true } = {}) {
  if (!await checkWorkload(ctx, phase, target, { waitRollout })) return false
  return checkExternal(ctx, phase, target)
}

/** Wait `seconds` while re-checking pod health, so a crashing version is caught before the pause ends. */
async function watch(ctx, seconds, target, phase) {
  let left = seconds
  while (left > 0) {
    if (ctx.now() > ctx.deadline) throw new ProgressiveError(`stage timeout reached during ${phase}; raise the stage's timeoutMinutes`)
    const chunk = Math.min(WATCH_INTERVAL_SECONDS, left)
    await ctx.sleep(chunk * 1000)
    left -= chunk
    const res = await kubectl(ctx, ['get', 'pods', ...nsArgs(target.namespace), `--selector=${Object.entries(target.selector).map(([k, v]) => `${k}=${v}`).join(',')}`, '-o', 'json'])
    let pods = null
    try { pods = res.code === 0 ? JSON.parse(res.stdout).items ?? [] : null } catch { /* treated as unknown */ }
    if (!pods) continue
    const verdict = evaluatePods(pods, { expected: target.expected ?? 1, maxRestarts: ctx.maxRestarts, sinceMs: ctx.startedAt - 60000 })
    if (!verdict.readiness.ok || !verdict.restarts.ok) {
      recordCheck(ctx, `${phase} (watch)`, verdict.readiness.ok ? 'restarts' : 'readiness', false,
        `${target.name}: ${verdict.readiness.ok ? verdict.restarts.detail : verdict.readiness.detail}`)
      return false
    }
  }
  if (seconds > 0) ctx.onLines([`[deploy] ${phase}: ${seconds}s watch window passed`])
  return true
}

function finish(ctx, outcome, reason) {
  ctx.record.outcome = outcome
  if (reason) ctx.record.reason = String(reason).slice(0, 300)
  ctx.onLines([`[deploy] ${ctx.record.strategy} outcome: ${outcome}${reason ? ` — ${reason}` : ''}`])
  return { ok: outcome === 'promoted', record: ctx.record }
}

function targetOf(dep, ns) {
  return { kind: 'deployment', name: dep.metadata.name, namespace: ns, selector: dep.spec.selector.matchLabels, expected: Number.isInteger(dep.spec.replicas) ? dep.spec.replicas : 1 }
}

// ─── Blue-green ──────────────────────────────────────────────────────────────

export async function deployBlueGreen(ctx, objects) {
  const spec = ctx.stage.blueGreen ?? {}
  const t = selectTargets(objects, { deployment: sub(spec.deployment, ctx.environment), service: sub(spec.service, ctx.environment) }, { requireService: true, block: 'blueGreen' })
  const ns = t.namespace ?? t.service.metadata?.namespace
  const name = t.deployment.metadata.name
  const svcName = t.service.metadata.name
  const baseSelector = t.service.spec.selector
  const live = await getJson(ctx, 'service', svcName, ns)
  const liveColor = live?.spec?.selector?.[COLOR_LABEL]
  const legacy = !liveColor && live ? await getJson(ctx, 'deployment', name, ns) : null
  const color = nextColor(liveColor)
  const previous = liveColor ? { name: `${name}-${liveColor}`, selector: { ...baseSelector, [COLOR_LABEL]: liveColor } }
    : legacy ? { name, selector: baseSelector } : null
  ctx.record.color = color
  if (liveColor) ctx.record.previousColor = liveColor
  else if (legacy) ctx.record.previousColor = 'unmanaged'
  ctx.onLines([`[blue-green] service/${svcName} serves ${liveColor ?? (legacy ? `deployment/${name} (no color yet)` : 'nothing yet')}; deploying ${color} as deployment/${name}-${color}`])

  const delay = durationSeconds(spec.scaleDownDelay, 60)
  ensureTime(ctx, delay, 'blueGreen.scaleDownDelay')
  if (t.others.length) await apply(ctx, t.others, 'resources')
  const colored = colorDeployment(t.deployment, color)
  const manifest = YAML.stringify(colored)
  const target = targetOf(colored, ns)
  let ready = false
  try {
    await apply(ctx, [colored, previewService(t.service, color)], `${color}`)
    ready = await analyse(ctx, 'pre-switch', target)
  } catch (err) {
    recordCheck(ctx, 'pre-switch', 'readiness', false, err.message)
  }
  if (!ready) {
    await scale(ctx, colored.metadata.name, ns, 0)
    return { ...finish(ctx, 'rolled_back', `analysis of ${color} failed; traffic was never switched`), manifest }
  }

  await apply(ctx, [serviceWithSelector(t.service, { ...baseSelector, [COLOR_LABEL]: color })], 'service')
  ctx.onLines([`[blue-green] switched service/${svcName} to ${color}`])

  let healthy = true
  if (delay > 0) {
    try {
      healthy = await watch(ctx, delay, target, 'post-switch') && await checkExternal(ctx, 'post-switch', target)
    } catch (err) {
      healthy = recordCheck(ctx, 'post-switch', 'readiness', false, err.message)
    }
  }
  if (!healthy) {
    if (!previous) {
      return { ...finish(ctx, 'failed', `${color} failed after the switch and there is no previous version to switch back to`), manifest }
    }
    await apply(ctx, [serviceWithSelector(t.service, previous.selector)], 'service-rollback')
    await scale(ctx, colored.metadata.name, ns, 0)
    ctx.onLines([`[blue-green] switched service/${svcName} back to deployment/${previous.name}`])
    return { ...finish(ctx, 'rolled_back', `${color} failed after the switch; traffic returned to ${previous.name}`), manifest }
  }
  if (previous) await scale(ctx, previous.name, ns, 0)
  return { ...finish(ctx, 'promoted'), manifest }
}

// ─── Canary ──────────────────────────────────────────────────────────────────

export async function deployCanary(ctx, objects) {
  const spec = ctx.stage.canary ?? {}
  const ingressName = sub(spec.ingress, ctx.environment)
  const ingressMode = Boolean(ingressName)
  const t = selectTargets(objects, { deployment: sub(spec.deployment, ctx.environment), service: sub(spec.service, ctx.environment) }, { requireService: ingressMode, block: 'canary' })
  const ns = t.namespace
  const name = t.deployment.metadata.name
  const steps = Array.isArray(spec.steps) ? spec.steps : []
  ctx.record.totalSteps = steps.length
  ctx.record.steps = []
  const manifest = YAML.stringify(t.deployment)

  const stable = await getJson(ctx, 'deployment', name, ns)
  if (!stable) {
    ctx.onLines([`[canary] deployment/${name} does not exist yet; the first version is rolled out directly`])
    await apply(ctx, objects, 'initial')
    const ok = await analyse(ctx, 'initial rollout', targetOf(t.deployment, ns))
    return { ...finish(ctx, ok ? 'promoted' : 'failed', ok ? undefined : 'the first rollout failed analysis and has no previous version to roll back to'), manifest }
  }
  const liveIngress = ingressMode ? await getJson(ctx, 'ingress', ingressName, ns ?? t.service.metadata?.namespace) : null
  if (ingressMode && !liveIngress) throw new ProgressiveError(`ingress "${ingressName}" (canary.ingress) was not found in the cluster`)

  const stableReplicas = Number.isInteger(stable.spec?.replicas) ? stable.spec.replicas : 1
  const canaryName = `${name}-canary`
  const cleanup = async () => {
    let removed = true
    if (ingressMode) removed = await remove(ctx, 'ingress', `${ingressName}-canary`, liveIngress.metadata?.namespace ?? ns) && removed
    removed = await remove(ctx, 'deployment', canaryName, ns) && removed
    if (ingressMode) removed = await remove(ctx, 'service', `${t.service.metadata.name}-canary`, t.service.metadata?.namespace ?? ns) && removed
    return removed
  }

  ensureTime(ctx, steps.reduce((sum, s) => sum + durationSeconds(s.pause, 0), 0), 'the canary pauses')
  if (t.others.length) await apply(ctx, t.others, 'resources')
  for (let i = 0; i < steps.length; i++) {
    const weight = steps[i].weight
    const plan = canaryReplicaPlan(stableReplicas, weight, ingressMode)
    const phase = `step ${i + 1}/${steps.length} (${weight}%)`
    const canary = canaryDeployment(t.deployment, plan.canary, { ingressMode, serviceSelector: t.service?.spec?.selector ?? {} })
    const objs = [canary]
    if (ingressMode) {
      const canarySvc = canaryService(t.service, name)
      objs.push(canarySvc, canaryIngress(liveIngress, t.service.metadata.name, canarySvc.metadata.name, weight))
    }
    ctx.onLines([`[canary] ${phase}: ${plan.canary} canary / ${plan.stable} stable replica(s) → ${ingressMode ? `ingress weight ${weight}%` : `~${plan.effectiveWeight}% of traffic`}`])
    let ok = false
    try {
      await apply(ctx, objs, `canary-${i + 1}`)
      const target = targetOf(canary, ns)
      ok = await checkWorkload(ctx, phase, target)
        && await watch(ctx, durationSeconds(steps[i].pause, 0), target, phase)
        && await checkExternal(ctx, phase, target)
    } catch (err) {
      recordCheck(ctx, phase, 'readiness', false, err.message)
    }
    ctx.record.steps.push({
      index: i + 1, weight, effectiveWeight: plan.effectiveWeight, canaryReplicas: plan.canary, stableReplicas: plan.stable,
      status: ok ? 'passed' : 'failed', at: new Date(ctx.now()).toISOString(),
    })
    if (!ok) {
      const removed = await cleanup()
      return { ...finish(ctx, 'rolled_back', removed
        ? `${phase} failed analysis; canary removed, stable untouched`
        : `${phase} failed analysis; stable untouched but the canary could NOT be removed (delete deployment/${canaryName} manually)`), manifest }
    }
  }

  ctx.onLines([`[canary] all ${steps.length} step(s) passed; promoting deployment/${name}`])
  let ok = false
  try {
    await apply(ctx, objects.filter(o => !t.others.includes(o)), 'promote')
    ok = await analyse(ctx, 'promotion', targetOf(t.deployment, ns))
  } catch (err) {
    recordCheck(ctx, 'promotion', 'readiness', false, err.message)
  }
  await cleanup()
  if (ok) return { ...finish(ctx, 'promoted'), manifest }
  const restored = await restoreSnapshots(ctx, [{ kind: 'deployment', name, namespace: ns, live: stable }])
  return { ...finish(ctx, restored ? 'rolled_back' : 'rollback_failed', restored ? 'promotion failed analysis; previous stable spec re-applied' : 'promotion failed analysis and the previous spec could not be restored'), manifest }
}

// ─── Rolling + analysis ──────────────────────────────────────────────────────

/** Container images referenced by the workloads of a manifest. */
export function manifestImages(text) {
  let objects = []
  try { objects = manifestObjects(text) } catch { return [] }
  const images = new Set()
  for (const o of objects) {
    if (!WORKLOAD_KINDS.has(o?.kind)) continue
    for (const c of o.spec?.template?.spec?.containers ?? []) if (typeof c?.image === 'string' && c.image) images.add(c.image)
  }
  return [...images].slice(0, 20)
}

/** Workloads declared in a manifest (kind, name, namespace). */
export function manifestWorkloads(text, defaultNamespace) {
  let objects = []
  try { objects = manifestObjects(text) } catch { return [] }
  return objects
    .filter(o => WORKLOAD_KINDS.has(o?.kind) && K8S_NAME_RE.test(o?.metadata?.name ?? ''))
    .slice(0, 10)
    .map(o => ({ kind: o.kind.toLowerCase(), name: o.metadata.name, namespace: typeof o.metadata.namespace === 'string' ? o.metadata.namespace : defaultNamespace }))
}

/** Live state of the workloads before a rolling deploy, so a failed analysis can re-apply the previous spec. */
export async function snapshotWorkloads(ctx, workloads) {
  const snapshots = []
  for (const w of workloads) {
    try { snapshots.push({ ...w, live: await getJson(ctx, w.kind, w.name, w.namespace) }) } catch (err) {
      ctx.onLines([`[analysis] could not snapshot ${w.kind}/${w.name}: ${err.message}`])
      snapshots.push({ ...w, live: undefined })
    }
  }
  return snapshots
}

/** Re-apply the snapshotted specs. Workloads that did not exist before are left in place. True when all restorable ones were restored. */
export async function restoreSnapshots(ctx, snapshots) {
  const restorable = snapshots.filter(s => s.live)
  for (const s of snapshots.filter(s => !s.live)) ctx.onLines([`[rollback] ${s.kind}/${s.name} had no previous version; left in place`])
  if (!restorable.length) return false
  try {
    await apply(ctx, restorable.map(s => reapplyable(s.live)), 'rollback')
  } catch (err) {
    ctx.onLines([`[rollback] ${err.message}`])
    return false
  }
  for (const s of restorable) {
    const res = await kubectl(ctx, ['rollout', 'status', `${s.kind}/${s.name}`, ...nsArgs(s.namespace), `--timeout=${Math.max(10, Math.min(300, remainingSeconds(ctx)))}s`])
    ctx.onLines([res.code === 0 ? `[rollback] ${s.kind}/${s.name} restored` : `[rollback] ${s.kind}/${s.name} restore not confirmed: ${firstLine(res.stderr || res.stdout)}`])
  }
  return true
}

/** Analysis after a rolling deploy of all workloads in `manifest`; `rollback()` is called on failure. */
export async function analyseRolling(ctx, manifest, defaultNamespace, rollback) {
  const workloads = manifestWorkloads(manifest, defaultNamespace)
  if (!workloads.length) ctx.onLines(['[analysis] no Deployment/StatefulSet/DaemonSet found in the applied manifest; only HTTP/Prometheus checks run'])
  let ok = true
  let first
  for (const w of workloads) {
    let live
    try { live = await getJson(ctx, w.kind, w.name, w.namespace) } catch (err) { live = null; ctx.onLines([`[analysis] ${err.message}`]) }
    const selector = live?.spec?.selector?.matchLabels
    if (!live || !selector) { ok = recordCheck(ctx, 'rollout', 'readiness', false, `${w.kind}/${w.name} not found or has no matchLabels selector`) && ok; continue }
    const expected = w.kind === 'daemonset' ? Number(live.status?.desiredNumberScheduled ?? 1) : Number.isInteger(live.spec?.replicas) ? live.spec.replicas : 1
    const target = { kind: w.kind, name: w.name, namespace: w.namespace, selector, expected }
    first ??= target
    ok = await checkWorkload(ctx, 'rollout', target) && ok
    if (!ok) break
  }
  if (ok) ok = await checkExternal(ctx, 'rollout', first)
  if (ok) return finish(ctx, 'promoted')
  let restored = false
  try { restored = await rollback() } catch (err) { ctx.onLines([`[rollback] ${err.message}`]) }
  return finish(ctx, restored ? 'rolled_back' : 'rollback_failed', restored ? 'analysis failed; previous version restored' : 'analysis failed and the previous version could not be restored')
}
