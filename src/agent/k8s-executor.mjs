// Kubernetes build-pod executor for the VynCICD runner.
//
// A stage with `executor: kubernetes` runs as an ephemeral Pod: an init container clones the repository at
// the pinned commit into an emptyDir, the build container runs the stage command with the stage image.
// Stage variables and vault secrets live only in a per-stage Secret (referenced via secretKeyRef, never as
// plain values in the pod spec). Pod and Secret are always deleted afterwards; resources left behind by a
// crashed runner are garbage-collected by label when the runner starts.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'

export const MANAGED_BY = 'vyncicd'
export const LABEL_MANAGED = 'app.kubernetes.io/managed-by'
export const LABEL_RUN = 'vyncicd.io/run-id'
export const LABEL_STAGE = 'vyncicd.io/stage'
export const LABEL_RUNNER = 'vyncicd.io/runner'
export const WORKSPACE_PATH = '/workspace'
export const GIT_URL_KEY = 'VYNCICD_GIT_URL'
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function k8sConfig(env = process.env) {
  return {
    namespace: env.RUNNER_K8S_NAMESPACE || 'vyncicd-builds',
    kubeconfig: env.RUNNER_K8S_KUBECONFIG || env.KUBECONFIG || '',
    gitImage: env.RUNNER_K8S_GIT_IMAGE || 'alpine/git:2.47.2',
    defaultImage: env.RUNNER_K8S_DEFAULT_IMAGE || 'node:20-bookworm',
    cpuRequest: env.RUNNER_K8S_CPU_REQUEST || '250m',
    cpuLimit: env.RUNNER_K8S_CPU_LIMIT || '2',
    memoryRequest: env.RUNNER_K8S_MEMORY_REQUEST || '512Mi',
    memoryLimit: env.RUNNER_K8S_MEMORY_LIMIT || '4Gi',
    imagePullSecret: env.RUNNER_K8S_IMAGE_PULL_SECRET || '',
    serviceAccount: env.RUNNER_K8S_SERVICE_ACCOUNT || '',
  }
}

/** Kubernetes label value: ≤63 chars of [A-Za-z0-9._-], starting and ending alphanumeric. */
export function labelValue(value) {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 63).replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
  return cleaned || 'x'
}

/** DNS-1123 resource name for a run stage, unique per attempt. */
export function resourceName(runId, stageName, suffix = randomBytes(3).toString('hex')) {
  const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const base = `vyncicd-${slug(runId).slice(0, 20)}-${slug(stageName).slice(0, 20)}`.replace(/-+$/g, '')
  return `${base}-${suffix}`.slice(0, 63).replace(/-+$/g, '')
}

export function resourceLabels({ runId, stageName, runnerId }) {
  return {
    [LABEL_MANAGED]: MANAGED_BY,
    [LABEL_RUN]: labelValue(runId),
    [LABEL_STAGE]: labelValue(stageName),
    [LABEL_RUNNER]: labelValue(runnerId),
  }
}

/** Keep only variables usable as container env names; values are coerced to strings. */
export function stageVariables(vars) {
  return Object.fromEntries(Object.entries(vars ?? {})
    .filter(([key, value]) => ENV_NAME_RE.test(key) && key !== GIT_URL_KEY && value !== undefined && value !== null)
    .map(([key, value]) => [key, String(value)]))
}

/** Secret holding the stage variables plus the authenticated clone URL (used only by the init container). */
export function buildSecretManifest({ name, namespace, labels, variables, gitUrl }) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace, labels },
    type: 'Opaque',
    stringData: { ...stageVariables(variables), [GIT_URL_KEY]: String(gitUrl ?? '') },
  }
}

export const CLONE_SCRIPT = [
  'set -eu',
  `cd ${WORKSPACE_PATH}`,
  'git init -q .',
  `git remote add origin "$${GIT_URL_KEY}"`,
  'git fetch -q --depth=1 origin "$VYNCICD_GIT_REF"',
  'git checkout -q --detach FETCH_HEAD',
  'echo "[clone] checked out $(git rev-parse HEAD)"',
].join('\n')

/**
 * Pod running one stage. `variables` are only referenced by name — their values live in the Secret.
 */
export function buildPodManifest({ name, namespace, labels, secretName, image, command, gitRef, variables, timeoutSeconds, config }) {
  const cfg = config ?? k8sConfig({})
  const ref = (key, optional = false) => ({ name: key, valueFrom: { secretKeyRef: { name: secretName, key, ...(optional ? { optional: true } : {}) } } })
  const hardened = {
    allowPrivilegeEscalation: false,
    seccompProfile: { type: 'RuntimeDefault' },
  }
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace, labels },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: Math.max(60, Math.ceil(Number(timeoutSeconds) || 300) + 120),
      terminationGracePeriodSeconds: 10,
      ...(cfg.serviceAccount ? { serviceAccountName: cfg.serviceAccount } : {}),
      ...(cfg.imagePullSecret ? { imagePullSecrets: [{ name: cfg.imagePullSecret }] } : {}),
      volumes: [{ name: 'workspace', emptyDir: {} }],
      initContainers: [{
        name: 'clone',
        image: cfg.gitImage,
        command: ['sh', '-c', CLONE_SCRIPT],
        env: [ref(GIT_URL_KEY), { name: 'VYNCICD_GIT_REF', value: String(gitRef) }, { name: 'HOME', value: '/tmp' }],
        volumeMounts: [{ name: 'workspace', mountPath: WORKSPACE_PATH }],
        resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' } },
        securityContext: { ...hardened, capabilities: { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'] } },
      }],
      containers: [{
        name: 'build',
        image: image || cfg.defaultImage,
        command: ['sh', '-c', String(command)],
        workingDir: WORKSPACE_PATH,
        env: Object.keys(stageVariables(variables)).sort().map(key => ref(key)),
        volumeMounts: [{ name: 'workspace', mountPath: WORKSPACE_PATH }],
        resources: {
          requests: { cpu: cfg.cpuRequest, memory: cfg.memoryRequest },
          limits: { cpu: cfg.cpuLimit, memory: cfg.memoryLimit },
        },
        securityContext: { ...hardened, capabilities: { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID'] } },
      }],
    },
  }
}

// ── kubectl plumbing ─────────────────────────────────────────────────────────

function kubectlArgs(config, args) {
  return [...(config.kubeconfig ? ['--kubeconfig', config.kubeconfig] : []), '-n', config.namespace, ...args]
}

/** Run kubectl, optionally feeding stdin. Resolves { code, stdout, stderr }; never rejects. */
export function kubectl(config, args, { input, timeoutMs = 60000, onLine } = {}) {
  return new Promise(resolve => {
    const child = spawn('kubectl', kubectlArgs(config, args), { shell: false, env: { ...process.env, KUBECONFIG: config.kubeconfig || process.env.KUBECONFIG || '' } })
    let stdout = ''
    let stderr = ''
    let pending = ''
    child.stdout.on('data', d => {
      const text = d.toString()
      if (!onLine) { stdout += text; return }
      pending += text
      const parts = pending.split('\n')
      pending = parts.pop() ?? ''
      for (const line of parts) if (line.length) onLine(line)
    })
    child.stderr.on('data', d => { stderr += d.toString() })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', err => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: err.message }) })
    child.on('close', code => {
      clearTimeout(timer)
      if (onLine && pending.length) onLine(pending)
      resolve({ code: code ?? 1, stdout, stderr })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function getPod(config, name) {
  const res = await kubectl(config, ['get', 'pod', name, '-o', 'json'], { timeoutMs: 30000 })
  if (res.code !== 0) return null
  try { return JSON.parse(res.stdout) } catch { return null }
}

/** Interpret pod status: 'pending' | 'running' | 'done' | 'clone_failed' | 'error'. */
export function podProgress(pod) {
  const status = pod?.status ?? {}
  const init = (status.initContainerStatuses ?? []).find(c => c.name === 'clone')
  const build = (status.containerStatuses ?? []).find(c => c.name === 'build')
  const initTerm = init?.state?.terminated
  if (initTerm && initTerm.exitCode !== 0) return { state: 'clone_failed', exitCode: initTerm.exitCode, reason: initTerm.reason }
  const waiting = init?.state?.waiting ?? build?.state?.waiting
  if (waiting && /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError|CreateContainerError/.test(waiting.reason ?? '')) {
    return { state: 'error', reason: `${waiting.reason}: ${waiting.message ?? ''}`.trim() }
  }
  const term = build?.state?.terminated
  if (term) return { state: 'done', exitCode: term.exitCode, reason: term.reason }
  if (status.phase === 'Failed') return { state: 'error', reason: status.reason || status.message || 'pod failed' }
  if (build?.state?.running) return { state: 'running' }
  return { state: 'pending' }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

export async function deleteStageResources(config, { podName, secretName }) {
  await kubectl(config, ['delete', 'pod', podName, '--ignore-not-found', '--wait=false', '--grace-period=5'], { timeoutMs: 30000 })
  await kubectl(config, ['delete', 'secret', secretName, '--ignore-not-found', '--wait=false'], { timeoutMs: 30000 })
}

/** Delete every pod/secret this runner created (stale after a crash, or in-flight on shutdown). */
export async function garbageCollect(config, runnerId) {
  const selector = `${LABEL_MANAGED}=${MANAGED_BY},${LABEL_RUNNER}=${labelValue(runnerId)}`
  const res = await kubectl(config, ['delete', 'pods,secrets', '-l', selector, '--ignore-not-found', '--wait=false'], { timeoutMs: 60000 })
  return res
}

/**
 * Execute a stage as a pod. `onLines` receives already-masked-by-caller log lines (the caller masks).
 * Returns { exitCode, durationMs }.
 */
export async function executeK8sStage({ run, stage, runnerId, gitUrl, variables, timeoutMs, onLines, config = k8sConfig() }) {
  const start = Date.now()
  const name = resourceName(run.id, stage.name)
  const secretName = `${name}-env`.slice(0, 63)
  const labels = resourceLabels({ runId: run.id, stageName: stage.name, runnerId })
  const gitRef = run.commitSha || run.checkoutSha || run.branch
  const secret = buildSecretManifest({ name: secretName, namespace: config.namespace, labels, variables, gitUrl })
  const pod = buildPodManifest({
    name, namespace: config.namespace, labels, secretName, image: stage.image, command: stage.run ?? 'true', gitRef,
    variables, timeoutSeconds: Math.ceil(timeoutMs / 1000), config,
  })
  const deadline = start + timeoutMs
  let exitCode = 1

  try {
    const created = await kubectl(config, ['create', '-f', '-'], { input: JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [secret, pod] }) })
    if (created.code !== 0) {
      onLines([`[k8s] could not create build pod: ${created.stderr.trim().slice(0, 500)}`])
      return { exitCode: 1, durationMs: Date.now() - start }
    }
    onLines([`[k8s] pod ${config.namespace}/${name} created (image ${pod.spec.containers[0].image})`])

    let progress = { state: 'pending' }
    while (Date.now() < deadline) {
      progress = podProgress(await getPod(config, name))
      if (progress.state !== 'pending') break
      await sleep(2000)
    }
    if (progress.state === 'clone_failed') {
      const logs = await kubectl(config, ['logs', name, '-c', 'clone', '--tail=50'], { timeoutMs: 30000 })
      onLines([...logs.stdout.split('\n').filter(Boolean), `[k8s] repository checkout failed (exit ${progress.exitCode})`])
      return { exitCode: progress.exitCode || 1, durationMs: Date.now() - start }
    }
    if (progress.state === 'error') {
      onLines([`[k8s] build pod failed to start: ${progress.reason}`])
      return { exitCode: 1, durationMs: Date.now() - start }
    }
    if (progress.state === 'pending') {
      onLines([`[k8s] stage timed out after ${timeoutMs}ms waiting for the pod to start`])
      return { exitCode: 124, durationMs: Date.now() - start }
    }

    const remaining = Math.max(1000, deadline - Date.now())
    await kubectl(config, ['logs', '-f', name, '-c', 'build'], { timeoutMs: remaining, onLine: line => onLines([line]) })

    while (Date.now() < deadline) {
      progress = podProgress(await getPod(config, name))
      if (progress.state === 'done' || progress.state === 'error') break
      await sleep(2000)
    }
    if (progress.state === 'done') {
      exitCode = progress.exitCode
      if (progress.reason === 'OOMKilled') onLines(['[k8s] build container was OOMKilled'])
    } else if (progress.state === 'error') {
      onLines([`[k8s] build pod failed: ${progress.reason}`])
    } else {
      onLines([`[k8s] stage timed out after ${timeoutMs}ms`])
      exitCode = 124
    }
    return { exitCode, durationMs: Date.now() - start }
  } finally {
    await deleteStageResources(config, { podName: name, secretName }).catch(() => {})
  }
}
