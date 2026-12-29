import { writeFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'
import YAML from 'yaml'
import {
  STRATEGIES, ProgressiveError, analyseRolling, createProgressiveContext, deployBlueGreen, deployCanary,
  manifestImages, manifestObjects, manifestWorkloads, restoreSnapshots, snapshotWorkloads,
} from './progressive-deploy.mjs'

/**
 * Deploy stages: the stage's environment selects the cluster (resolved by the server at run time).
 *  - kubectl (default): apply the stage's inline manifest; the manifest decides the namespace.
 *  - helm: `helm upgrade --install --atomic --wait` a chart from the repo, a repo/chart or oci:// reference.
 *  - kustomize: `kubectl apply -k <overlay>` (kubectl's built-in kustomize).
 * External commands run with argument arrays (never a shell). Repository paths may not leave the checkout.
 * After a successful apply the workloads' images are resolved to digests (best effort) and returned so the
 * server records exactly what runs; promotion and rollback runs then pin those digests.
 */

export const DEPLOY_TOOLS = ['kubectl', 'helm', 'kustomize']
const RELEASE_RE = /^[a-z0-9]([-a-z0-9]{0,51}[a-z0-9])?$/
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const OBJECT_NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/
const SET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.\-[\]]{0,199}$/
const HELM_TIMEOUT_RE = /^\d{1,4}[smh]$/
const CHART_VERSION_RE = /^[0-9A-Za-z.+~^*<>=, ]{1,64}$/
const OCI_REF_RE = /^oci:\/\/[A-Za-z0-9._\-:/]+$/
const REPO_CHART_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/
const DIGEST_RE = /@(sha256:[a-f0-9]{64})$/
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet'])

class DeployError extends Error {}

/** Replace {{env}} with the target environment name. */
export function substituteEnv(value, environment) {
  return String(value).replace(/\{\{\s*env\s*\}\}/g, environment)
}

/** Absolute path of a repository-relative path; throws when it is absolute or escapes the checkout (incl. via symlinks). */
export function workspacePath(workDir, rel, label = 'path') {
  if (typeof rel !== 'string' || !rel.trim()) throw new DeployError(`${label} is required`)
  const p = rel.trim()
  if (p.startsWith('-') || /[\0\r\n]/.test(p)) throw new DeployError(`${label} "${p}" is not allowed`)
  if (path.posix.isAbsolute(p) || path.win32.isAbsolute(p) || p.startsWith('~')) throw new DeployError(`${label} "${p}" must be relative to the repository root`)
  const root = path.resolve(workDir)
  const abs = path.resolve(root, p)
  const inside = (base, target) => target === base || target.startsWith(base + path.sep)
  if (!inside(root, abs)) throw new DeployError(`${label} "${p}" leaves the repository checkout`)
  if (existsSync(abs) && !inside(realpathSync(root), realpathSync(abs))) {
    throw new DeployError(`${label} "${p}" resolves outside the repository checkout`)
  }
  return abs
}

/** Image reference without tag or digest: `reg:5000/o/r:tag@sha256:..` → `reg:5000/o/r`. */
export function imageRepository(ref) {
  const r = String(ref ?? '').split('@')[0]
  const slash = r.lastIndexOf('/')
  const colon = r.lastIndexOf(':')
  return colon > slash ? r.slice(0, colon) : r
}

function comparableRepo(ref) {
  return imageRepository(ref).toLowerCase().replace(/^(docker\.io|index\.docker\.io)\//, '').replace(/^library\//, '')
}

export function digestOf(ref) {
  return String(ref ?? '').match(DIGEST_RE)?.[1]
}

/** Rewrite `image:` fields whose repository matches a pinned `repo@sha256:...` reference to that exact digest. */
export function pinImages(text, pinnedRefs) {
  const byRepo = new Map((pinnedRefs ?? []).filter(digestOf).map(ref => [comparableRepo(ref), ref]))
  if (!byRepo.size) return text
  return text.replace(/^(\s*-?\s*image:\s*)(["']?)([^\s"'#]+)\2/gm, (match, prefix, quote, image) => {
    const pinned = byRepo.get(comparableRepo(image))
    return pinned ? `${prefix}${quote}${pinned}${quote}` : match
  })
}

/** Workloads (Deployment/StatefulSet/DaemonSet) declared in a multi-document manifest. */
export function workloadsFromManifest(text) {
  const objects = []
  try {
    for (const doc of YAML.parseAllDocuments(String(text ?? ''))) {
      try {
        const obj = doc.toJS()
        if (obj?.kind === 'List' && Array.isArray(obj.items)) objects.push(...obj.items)
        else objects.push(obj)
      } catch { /* unparsable document: skipped */ }
    }
  } catch { return [] }
  return objects
    .filter(o => o && WORKLOAD_KINDS.has(o.kind) && typeof o.metadata?.name === 'string' && OBJECT_NAME_RE.test(o.metadata.name))
    .slice(0, 20)
    .map(o => ({ kind: o.kind.toLowerCase(), name: o.metadata.name, namespace: typeof o.metadata.namespace === 'string' ? o.metadata.namespace : undefined }))
}

function firstLine(text) {
  return String(text ?? '').trim().split('\n')[0]?.slice(0, 300) ?? ''
}

/** Resolve the images the applied workloads actually run, preferring repo@sha256 digests from pod status. */
export async function resolveDeployedImages({ manifest, kubeArgs, defaultNamespace, exec, env, onLines, waitSeconds = 0 }) {
  const images = new Set()
  const digests = new Set()
  for (const w of workloadsFromManifest(manifest)) {
    const ns = w.namespace ?? defaultNamespace
    const nsArgs = ns && K8S_NAME_RE.test(ns) ? [`--namespace=${ns}`] : []
    if (waitSeconds > 0) {
      const rollout = await exec('kubectl', [...kubeArgs, 'rollout', 'status', `${w.kind}/${w.name}`, ...nsArgs, `--timeout=${waitSeconds}s`], { env })
      if (rollout.code !== 0) onLines([`[deploy] ${w.kind}/${w.name} rollout not confirmed: ${firstLine(rollout.stderr || rollout.stdout)}`])
    }
    const live = await exec('kubectl', [...kubeArgs, 'get', w.kind, w.name, ...nsArgs, '-o', 'json'], { env })
    if (live.code !== 0) continue
    let obj
    try { obj = JSON.parse(live.stdout) } catch { continue }
    const specImages = (obj.spec?.template?.spec?.containers ?? []).map(c => c?.image).filter(i => typeof i === 'string' && i)
    const unresolved = []
    for (const image of specImages) {
      images.add(image)
      if (digestOf(image)) digests.add(image)
      else unresolved.push(image)
    }
    const labels = obj.spec?.selector?.matchLabels
    if (!unresolved.length || !labels || typeof labels !== 'object' || !Object.keys(labels).length) continue
    const selector = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',')
    const pods = await exec('kubectl', [...kubeArgs, 'get', 'pods', ...nsArgs, `--selector=${selector}`, '-o', 'json'], { env })
    if (pods.code !== 0) continue
    let items = []
    try { items = JSON.parse(pods.stdout).items ?? [] } catch { continue }
    for (const pod of items) {
      if (pod?.metadata?.deletionTimestamp) continue
      for (const cs of pod?.status?.containerStatuses ?? []) {
        const image = unresolved.find(i => i === cs?.image || comparableRepo(i) === comparableRepo(cs?.image))
        const digest = digestOf(String(cs?.imageID ?? '').replace(/^docker-pullable:\/\//, ''))
        if (image && digest) digests.add(`${imageRepository(image)}@${digest}`)
      }
    }
  }
  return { images: [...images], imageDigests: [...digests] }
}

const defaultExec = (cmd, args, opts = {}) => new Promise(resolve => {
  execFile(cmd, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({
      code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
      stdout: String(stdout ?? ''),
      stderr: String(stderr || (err?.message ?? '')),
      missing: err?.code === 'ENOENT',
    })
  })
})

/** Variables describing the image being deployed; promotion/rollback runs pin them to the recorded digest. */
export function imageVariables(run, env) {
  const promotion = run?.promotion
  const pinned = promotion?.imageDigests?.[0] ?? promotion?.images?.[0]
  const image = pinned ?? env.K8S_IMAGE ?? ''
  const repository = imageRepository(image)
  const tag = image.split('@')[0].slice(repository.length).replace(/^:/, '')
  const all = promotion?.imageDigests?.length ? promotion.imageDigests : promotion?.images?.length ? promotion.images : [image]
  return {
    VYNCICD_IMAGE: image,
    VYNCICD_IMAGE_REPOSITORY: repository,
    VYNCICD_IMAGE_TAG: tag,
    VYNCICD_IMAGE_DIGEST: digestOf(image) ?? '',
    VYNCICD_IMAGES: all.filter(Boolean).join(','),
    ...(pinned ? { K8S_IMAGE: pinned } : {}),
  }
}

/** `helm upgrade --install` arguments. Values are escaped for helm's --set parser (backslashes and commas). */
export function helmUpgradeArgs({ release, chart, namespace, valuesFiles = [], set = {}, timeout, chartVersion, kubeconfigPath, context }) {
  const escape = v => String(v).replace(/\\/g, '\\\\').replace(/,/g, '\\,')
  return [
    'upgrade', '--install', release, chart,
    '--atomic', '--wait', '--timeout', timeout,
    '--kubeconfig', kubeconfigPath,
    ...(context ? ['--kube-context', context] : []),
    ...(namespace ? ['--namespace', namespace] : []),
    ...(chartVersion ? ['--version', chartVersion] : []),
    ...valuesFiles.flatMap(f => ['--values', f]),
    ...Object.entries(set).flatMap(([k, v]) => ['--set', `${k}=${escape(v)}`]),
  ]
}

function resolveChart(workDir, chart, environment) {
  const c = substituteEnv(chart ?? '', environment).trim()
  if (!c) throw new DeployError('helm chart is required')
  if (c.startsWith('oci://')) {
    if (!OCI_REF_RE.test(c) || c.split('/').includes('..')) throw new DeployError(`helm chart reference "${c}" is invalid`)
    return { chart: c, source: c }
  }
  const local = workspacePath(workDir, c, 'helm chart')
  if (existsSync(local)) return { chart: local, source: c, local: true }
  if (REPO_CHART_RE.test(c)) return { chart: c, source: c }
  throw new DeployError(`helm chart "${c}" was not found in the repository`)
}

async function deployHelm({ stage, target, workDir, deployEnv, timeoutMs, runCommand, onLines, exec, resolveTemplate }) {
  const environment = target.environment
  const release = substituteEnv(stage.release ?? '', environment).trim()
  if (!RELEASE_RE.test(release)) throw new DeployError(`helm release "${release}" must be lowercase letters, digits and "-" (max 53)`)
  const namespace = stage.namespace ? substituteEnv(stage.namespace, environment).trim() : ''
  if (namespace && !K8S_NAME_RE.test(namespace)) throw new DeployError(`helm namespace "${namespace}" is invalid`)
  const timeout = stage.helmTimeout ?? `${Math.max(60, Math.floor(timeoutMs / 1000) - 30)}s`
  if (!HELM_TIMEOUT_RE.test(timeout)) throw new DeployError(`helm timeout "${timeout}" is invalid`)
  if (stage.chartVersion && !CHART_VERSION_RE.test(stage.chartVersion)) throw new DeployError('helm chart version is invalid')
  const { chart, source, local } = resolveChart(workDir, stage.chart, environment)

  const valuesFiles = []
  const valuesNames = []
  for (const file of stage.valuesFiles ?? []) {
    const rel = substituteEnv(file, environment)
    const abs = workspacePath(workDir, rel, 'helm values file')
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new DeployError(`helm values file "${rel}" was not found in the repository`)
    valuesFiles.push(abs)
    valuesNames.push(rel)
  }
  const set = {}
  for (const [key, raw] of Object.entries(stage.set ?? {})) {
    if (!SET_KEY_RE.test(key)) throw new DeployError(`helm set key "${key}" is invalid`)
    const value = resolveTemplate(substituteEnv(String(raw ?? ''), environment), deployEnv)
    if (/[\r\n\0]/.test(value)) throw new DeployError(`helm set value for "${key}" must be a single line`)
    set[key] = value
  }

  const version = await exec('helm', ['version', '--short'], { env: deployEnv, timeoutMs: 15000 })
  if (version.missing) {
    throw new DeployError('helm binary not found on the runner host. Install Helm 3 (https://helm.sh/docs/intro/install/) and put it on the runner PATH.')
  }
  if (version.code !== 0) throw new DeployError(`helm is not usable: ${firstLine(version.stderr)}`)

  if (deployEnv.VYNCICD_IMAGE_DIGEST && !Object.values(stage.set ?? {}).some(v => String(v).includes('${VYNCICD_IMAGE'))) {
    onLines([`[helm] warning: this run pins ${deployEnv.VYNCICD_IMAGE}; reference \${VYNCICD_IMAGE_REPOSITORY} / \${VYNCICD_IMAGE_DIGEST} in "set" so the chart deploys it`])
  }
  onLines([
    `[helm] ${version.stdout.trim()} environment=${environment} cluster=${target.cluster}`,
    `[helm] upgrade --install ${release} ${source}${namespace ? ` --namespace ${namespace}` : ''}${valuesNames.length ? ` values=${valuesNames.join(',')}` : ''}${Object.keys(set).length ? ` set=${Object.keys(set).join(',')}` : ''} --atomic --wait --timeout ${timeout}`,
  ])

  if (local && statSync(chart).isDirectory() && existsSync(path.join(chart, 'Chart.yaml'))
    && /^dependencies:/m.test(readFileSync(path.join(chart, 'Chart.yaml'), 'utf8'))) {
    const deps = await runCommand('helm', ['dependency', 'build', chart], { cwd: workDir, env: deployEnv }, onLines, timeoutMs)
    if (deps.exitCode !== 0) return deps
  }

  const kubeconfigPath = target.kubeconfigPath
  const result = await runCommand('helm', helmUpgradeArgs({
    release, chart, namespace, valuesFiles, set, timeout, chartVersion: stage.chartVersion, kubeconfigPath, context: target.context,
  }), { cwd: workDir, env: deployEnv }, onLines, timeoutMs)
  if (result.exitCode !== 0) return result
  const manifest = await exec('helm', [
    'get', 'manifest', release, '--kubeconfig', kubeconfigPath,
    ...(target.context ? ['--kube-context', target.context] : []), ...(namespace ? ['--namespace', namespace] : []),
  ], { env: deployEnv })
  return {
    ...result,
    manifest: manifest.code === 0 ? manifest.stdout : '',
    source: `${source}${stage.chartVersion ? `@${stage.chartVersion}` : ''} release=${release}`,
    namespace,
    // Restores the previous release revision when post-deploy analysis fails.
    rollbackArgs: [
      'rollback', release, '--wait', '--timeout', timeout, '--kubeconfig', kubeconfigPath,
      ...(target.context ? ['--kube-context', target.context] : []), ...(namespace ? ['--namespace', namespace] : []),
    ],
  }
}

async function deployKustomize({ stage, target, workDir, deployEnv, timeoutMs, runCommand, onLines, exec, kubeArgs, pinnedRefs, beforeApply }) {
  const rel = substituteEnv(stage.overlay ?? '', target.environment).trim()
  const overlay = workspacePath(workDir, rel, 'kustomize overlay')
  if (!existsSync(overlay) || !statSync(overlay).isDirectory()) throw new DeployError(`kustomize overlay "${rel}" was not found in the repository`)
  if (!['kustomization.yaml', 'kustomization.yml', 'Kustomization'].some(f => existsSync(path.join(overlay, f)))) {
    throw new DeployError(`kustomize overlay "${rel}" has no kustomization.yaml`)
  }
  onLines([`[kustomize] environment=${target.environment} cluster=${target.cluster} overlay=${rel}`])
  if (!pinnedRefs.some(digestOf)) {
    if (beforeApply) {
      const preview = await exec('kubectl', ['kustomize', overlay], { env: deployEnv, cwd: workDir })
      if (preview.code === 0) await beforeApply(preview.stdout)
    }
    const result = await runCommand('kubectl', [...kubeArgs, 'apply', '-k', overlay], { cwd: workDir, env: deployEnv }, onLines, timeoutMs)
    if (result.exitCode !== 0) return result
    const rendered = await exec('kubectl', ['kustomize', overlay], { env: deployEnv, cwd: workDir })
    return { ...result, manifest: rendered.code === 0 ? rendered.stdout : '', source: rel }
  }
  // Promotion/rollback: render the overlay, pin the recorded digests, then apply exactly that.
  const rendered = await exec('kubectl', ['kustomize', overlay], { env: deployEnv, cwd: workDir })
  if (rendered.code !== 0) throw new DeployError(`kubectl kustomize failed: ${firstLine(rendered.stderr)}`)
  const manifest = pinImages(rendered.stdout, pinnedRefs)
  const file = path.join(workDir, `.vyncicd-${String(stage.name).replace(/[^A-Za-z0-9_.-]/g, '_')}-kustomize.yaml`)
  writeFileSync(file, manifest, 'utf8')
  onLines([`[kustomize] pinned images: ${pinnedRefs.join(', ')}`])
  if (beforeApply) await beforeApply(manifest)
  const result = await runCommand('kubectl', [...kubeArgs, 'apply', '-f', file], { cwd: workDir, env: deployEnv }, onLines, timeoutMs)
  return { ...result, manifest, source: rel }
}

export async function executeDeployStage({ run, stage, workDir, env, timeoutMs, runCommand, onLines, resolveTarget, resolveTemplate, exec = defaultExec, sleep, fetchImpl }) {
  const environment = stage.environment ?? run.environment ?? ''
  let target
  try {
    target = await resolveTarget(environment)
  } catch (err) {
    target = { ok: false, reason: `could not resolve deploy target: ${err.message}` }
  }
  if (!target?.ok) {
    onLines([`[deploy] blocked: ${target?.reason ?? 'deploy target unavailable'}`])
    return { exitCode: 1, durationMs: 0 }
  }

  const tool = stage.deployTool ?? 'kubectl'
  if (!DEPLOY_TOOLS.includes(tool)) {
    onLines([`[deploy] unknown deploy tool "${tool}"`])
    return { exitCode: 1, durationMs: 0 }
  }

  const deployEnv = {
    ...env,
    ...(target.variables ?? {}),
    DEPLOY_ENV: target.environment,
    DEPLOY_CLUSTER: target.cluster,
    DEPLOY_URL: target.url ?? '',
    KUBECONFIG: target.kubeconfigPath,
    ...imageVariables(run, env),
  }
  const pinnedRefs = run?.promotion?.imageDigests ?? run?.verifiedImages ?? []
  if (run?.promotion) {
    onLines([`[deploy] ${run.promotion.kind} of deployment ${run.promotion.sourceDeploymentId} from ${run.promotion.sourceEnvironment}; image ${deployEnv.VYNCICD_IMAGE || 'unknown'}`])
  }
  const kubeArgs = ['--kubeconfig', target.kubeconfigPath, ...(target.context ? ['--context', target.context] : [])]

  const strategy = stage.strategy ?? 'rolling'
  if (!STRATEGIES.includes(strategy)) {
    onLines([`[deploy] unknown deploy strategy "${strategy}"`])
    return { exitCode: 1, durationMs: 0 }
  }
  if (strategy !== 'rolling' && tool !== 'kubectl') {
    onLines([`[deploy] strategy "${strategy}" is only supported for kubectl manifest deploys; use "rolling" with analysis for ${tool}`])
    return { exitCode: 1, durationMs: 0 }
  }
  const progressiveCtx = createProgressiveContext({
    stage, environment: target.environment, kubeArgs, exec, runCommand, onLines, env: deployEnv, workDir, timeoutMs,
    resolveTemplate, sleep, fetchImpl,
  })
  const analysed = strategy === 'rolling' && stage.analysis && typeof stage.analysis === 'object' && Object.keys(stage.analysis).length > 0
  let snapshots = []
  const snapshot = async manifestText => { snapshots = await snapshotWorkloads(progressiveCtx, manifestWorkloads(manifestText)) }
  const startedAt = Date.now()

  let outcome
  try {
    if (tool === 'helm') {
      outcome = await deployHelm({ stage, target, workDir, deployEnv, timeoutMs, runCommand, onLines, exec, resolveTemplate })
    } else if (tool === 'kustomize') {
      outcome = await deployKustomize({ stage, target, workDir, deployEnv, timeoutMs, runCommand, onLines, exec, kubeArgs, pinnedRefs, beforeApply: analysed ? snapshot : undefined })
    } else {
      const rawManifest = stage.manifest ?? stage.run
      if (!rawManifest) {
        onLines(['[runner] no manifest or run command for deploy stage'])
        return { exitCode: 1, durationMs: 0 }
      }
      const manifestPath = path.join(workDir, `${stage.name}.yaml`)
      const manifest = pinImages(resolveTemplate(rawManifest, deployEnv), pinnedRefs)
      writeFileSync(manifestPath, manifest, 'utf8')
      if (strategy !== 'rolling') {
        onLines([`[kubectl] ${strategy} deploy environment=${target.environment} cluster=${target.cluster} (namespace from manifest)`])
        const objects = manifestObjects(manifest)
        const res = strategy === 'blue-green' ? await deployBlueGreen(progressiveCtx, objects) : await deployCanary(progressiveCtx, objects)
        outcome = { exitCode: res.ok ? 0 : 1, durationMs: Date.now() - startedAt, manifest: res.manifest, source: `manifest:${stage.name}`, progressive: res.record }
      } else {
        if (analysed) await snapshot(manifest)
        onLines([`[kubectl] environment=${target.environment} cluster=${target.cluster} (namespace from manifest)`])
        const result = await runCommand('kubectl', [...kubeArgs, 'apply', '-f', manifestPath], { cwd: workDir, env: deployEnv }, onLines, timeoutMs)
        outcome = { ...result, manifest, source: `manifest:${stage.name}` }
      }
    }
  } catch (err) {
    if (!(err instanceof DeployError) && !(err instanceof ProgressiveError)) throw err
    onLines([`[${tool}] ${err.message}`])
    if (strategy !== 'rolling' && progressiveCtx.applied > 0) {
      progressiveCtx.record.outcome = 'failed'
      progressiveCtx.record.reason = err.message.slice(0, 300)
      return { exitCode: 1, durationMs: Date.now() - startedAt, deployment: failedReport(tool, `manifest:${stage.name}`, undefined, '', progressiveCtx.record) }
    }
    return { exitCode: 1, durationMs: 0 }
  }
  if (outcome.exitCode !== 0 && !outcome.progressive) return { exitCode: outcome.exitCode, durationMs: outcome.durationMs }

  if (analysed) {
    onLines([`[analysis] rolling deploy: analysing the rollout`])
    const rollback = tool === 'helm'
      ? async () => (await runCommand('helm', outcome.rollbackArgs, { cwd: workDir, env: deployEnv }, onLines, timeoutMs)).exitCode === 0
      : () => restoreSnapshots(progressiveCtx, snapshots)
    const verdict = await analyseRolling(progressiveCtx, outcome.manifest, outcome.namespace || undefined, rollback)
    outcome = { ...outcome, exitCode: verdict.ok ? 0 : 1, progressive: verdict.record }
  }
  if (outcome.exitCode !== 0) {
    return {
      exitCode: outcome.exitCode,
      durationMs: Date.now() - startedAt,
      deployment: failedReport(tool, outcome.source, outcome.namespace, outcome.manifest, outcome.progressive),
    }
  }

  let resolved = { images: [], imageDigests: [] }
  try {
    resolved = await resolveDeployedImages({
      manifest: outcome.manifest, kubeArgs, defaultNamespace: outcome.namespace || undefined, exec, env: deployEnv, onLines,
      // helm --wait and the progressive strategies already waited for the rollout
      waitSeconds: tool === 'helm' || outcome.progressive ? 0 : Math.max(10, Math.min(120, Math.floor(timeoutMs / 2000))),
    })
  } catch (err) {
    onLines([`[deploy] could not resolve deployed images: ${err.message}`])
  }
  if (resolved.imageDigests.length) onLines([`[deploy] deployed image digests: ${resolved.imageDigests.join(', ')}`])
  else if (resolved.images.length) onLines([`[deploy] deployed images (digest not resolved): ${resolved.images.join(', ')}`])
  const pinnedDigests = pinnedRefs.map(digestOf).filter(Boolean)
  if (pinnedDigests.length && resolved.imageDigests.length && !resolved.imageDigests.some(r => pinnedDigests.includes(digestOf(r)))) {
    onLines([`[deploy] warning: none of the deployed digests match the pinned image ${pinnedRefs.join(', ')}`])
  }

  return {
    exitCode: 0,
    durationMs: outcome.progressive ? Date.now() - startedAt : outcome.durationMs,
    deployment: {
      tool,
      source: outcome.source,
      ...(outcome.namespace ? { namespace: outcome.namespace } : {}),
      images: resolved.images,
      imageDigests: resolved.imageDigests,
      ...(outcome.progressive ? { strategy, progressive: outcome.progressive } : {}),
    },
  }
}

/** Report of a deploy that reached the cluster but failed analysis, so the attempt and its rollback are recorded. */
function failedReport(tool, source, namespace, manifest, progressive) {
  if (!progressive) return undefined
  return {
    tool,
    source,
    ...(namespace ? { namespace } : {}),
    images: manifestImages(manifest),
    imageDigests: [],
    strategy: progressive.strategy,
    progressive,
  }
}
