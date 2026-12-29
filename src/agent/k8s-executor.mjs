// Kubernetes build-pod executor for the VynCICD runner.
//
// A stage with `executor: kubernetes` runs as an ephemeral Pod: an init container clones the repository at
// the pinned commit into an emptyDir, the build container runs the stage command with the stage image.
// Stage variables and vault secrets live only in a per-stage Secret (referenced via secretKeyRef, never as
// plain values in the pod spec). Pod and Secret are always deleted afterwards; resources left behind by a
// crashed runner are garbage-collected by label when the runner starts.
//
// Files mode (stages with artifacts, cache, JUnit reports or dependency artifacts): a `collect` sidecar
// shares the workspace. The runner streams inputs into it with `kubectl exec tar` before the build command
// starts (the command waits for /vyncicd/ready), and streams declared outputs back out after the build
// container exits, before the pod is deleted. Cancelling the run deletes the pod immediately.

import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { createTarball, extractTarball } from './workspace-files.mjs'

export const MANAGED_BY = 'vyncicd'
export const LABEL_MANAGED = 'app.kubernetes.io/managed-by'
export const LABEL_RUN = 'vyncicd.io/run-id'
export const LABEL_STAGE = 'vyncicd.io/stage'
export const LABEL_RUNNER = 'vyncicd.io/runner'
export const WORKSPACE_PATH = '/workspace'
export const GIT_URL_KEY = 'VYNCICD_GIT_URL'
export const CTL_PATH = '/vyncicd'
export const READY_FILE = `${CTL_PATH}/ready`
export const INPUT_WAIT_SECONDS = 600
export const COLLECT_CONTAINER = 'collect'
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
  `git fetch -q --depth=1 "$${GIT_URL_KEY}" "$VYNCICD_GIT_REF"`,
  'git checkout -q --detach FETCH_HEAD',
  'echo "[clone] checked out $(git rev-parse HEAD)"',
].join('\n')

/** Sidecar that only keeps the workspace reachable for `kubectl exec` until the pod is deleted. */
export const COLLECT_SCRIPT = "trap 'exit 0' TERM INT; while :; do sleep 1; done"

/** Build command that first waits until the runner has delivered the stage inputs. */
export function waitForInputsCommand(command) {
  return [
    `i=0; while [ ! -f ${READY_FILE} ]; do`,
    `  i=$((i+1)); if [ "$i" -gt ${INPUT_WAIT_SECONDS} ]; then echo "[k8s] stage inputs were not delivered" >&2; exit 125; fi`,
    '  sleep 1',
    'done',
    String(command),
  ].join('\n')
}

/**
 * Pod running one stage. `variables` are only referenced by name — their values live in the Secret.
 * `files` ({ inputs: boolean }) adds the collect sidecar and, with inputs, makes the build wait for them.
 */
export function buildPodManifest({ name, namespace, labels, secretName, image, command, gitRef, variables, timeoutSeconds, config, files }) {
  const cfg = config ?? k8sConfig({})
  const ref = (key, optional = false) => ({ name: key, valueFrom: { secretKeyRef: { name: secretName, key, ...(optional ? { optional: true } : {}) } } })
  const hardened = {
    allowPrivilegeEscalation: false,
    seccompProfile: { type: 'RuntimeDefault' },
  }
  const fileCaps = { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'] }
  const workspaceMount = { name: 'workspace', mountPath: WORKSPACE_PATH }
  const ctlMount = { name: 'ctl', mountPath: CTL_PATH }
  const buildCommand = files?.inputs ? waitForInputsCommand(command) : String(command)
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace, labels },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: Math.max(60, Math.ceil(Number(timeoutSeconds) || 300) + 120 + (files?.inputs ? INPUT_WAIT_SECONDS : 0)),
      terminationGracePeriodSeconds: 10,
      ...(cfg.serviceAccount ? { serviceAccountName: cfg.serviceAccount } : {}),
      ...(cfg.imagePullSecret ? { imagePullSecrets: [{ name: cfg.imagePullSecret }] } : {}),
      volumes: [{ name: 'workspace', emptyDir: {} }, ...(files ? [{ name: 'ctl', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } }] : [])],
      initContainers: [{
        name: 'clone',
        image: cfg.gitImage,
        command: ['sh', '-c', CLONE_SCRIPT],
        env: [ref(GIT_URL_KEY), { name: 'VYNCICD_GIT_REF', value: String(gitRef) }, { name: 'HOME', value: '/tmp' }],
        volumeMounts: [workspaceMount],
        resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' } },
        securityContext: { ...hardened, capabilities: fileCaps },
      }],
      containers: [{
        name: 'build',
        image: image || cfg.defaultImage,
        command: ['sh', '-c', buildCommand],
        workingDir: WORKSPACE_PATH,
        env: Object.keys(stageVariables(variables)).sort().map(key => ref(key)),
        volumeMounts: [workspaceMount, ...(files ? [{ ...ctlMount, readOnly: true }] : [])],
        resources: {
          requests: { cpu: cfg.cpuRequest, memory: cfg.memoryRequest },
          limits: { cpu: cfg.cpuLimit, memory: cfg.memoryLimit },
        },
        securityContext: { ...hardened, capabilities: { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETUID', 'SETGID'] } },
      }, ...(files ? [{
        name: COLLECT_CONTAINER,
        image: cfg.gitImage,
        command: ['sh', '-c', COLLECT_SCRIPT],
        workingDir: WORKSPACE_PATH,
        volumeMounts: [workspaceMount, ctlMount],
        resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '1', memory: '512Mi' } },
        securityContext: { ...hardened, capabilities: fileCaps },
      }] : [])],
    },
  }
}

// ── kubectl plumbing ─────────────────────────────────────────────────────────

function kubectlArgs(config, args) {
  return [...(config.kubeconfig ? ['--kubeconfig', config.kubeconfig] : []), '-n', config.namespace, ...args]
}

/**
 * Run kubectl. stdin comes from `input` (string) or `inputFile`; stdout is collected, split into lines for
 * `onLine`, or streamed to `stdoutFile` (killed past `maxStdoutBytes`). `signal` aborts (kills) it.
 * Resolves { code, stdout, stderr, aborted?, overflow? }; never rejects.
 */
export function kubectl(config, args, { input, inputFile, timeoutMs = 60000, onLine, signal, stdoutFile, maxStdoutBytes } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve({ code: 130, stdout: '', stderr: 'aborted', aborted: true }); return }
    const child = spawn('kubectl', kubectlArgs(config, args), { shell: false, env: { ...process.env, KUBECONFIG: config.kubeconfig || process.env.KUBECONFIG || '' } })
    let stdout = ''
    let stderr = ''
    let pending = ''
    let aborted = false
    let overflow = false
    let outBytes = 0
    const sink = stdoutFile ? createWriteStream(stdoutFile) : null
    const sinkDone = sink ? new Promise(r => { sink.on('close', r); sink.on('error', r) }) : Promise.resolve()
    child.stdout.on('data', d => {
      if (sink) {
        outBytes += d.length
        if (maxStdoutBytes && outBytes > maxStdoutBytes) { overflow = true; child.kill('SIGKILL'); return }
        sink.write(d)
        return
      }
      const text = d.toString()
      if (!onLine) { stdout += text; return }
      pending += text
      const parts = pending.split('\n')
      pending = parts.pop() ?? ''
      for (const line of parts) if (line.length) onLine(line)
    })
    child.stderr.on('data', d => { if (stderr.length < 65536) stderr += d.toString() })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    const onAbort = () => { aborted = true; child.kill('SIGKILL') }
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = result => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      sink?.end()
      void sinkDone.then(() => resolve({ ...result, ...(aborted ? { aborted } : {}), ...(overflow ? { overflow } : {}) }))
    }
    child.on('error', err => finish({ code: 127, stdout, stderr: err.message }))
    child.on('close', code => {
      if (onLine && pending.length) onLine(pending)
      finish({ code: code ?? 1, stdout, stderr })
    })
    child.stdin.on('error', () => { /* the process exited before reading all input */ })
    if (inputFile) createReadStream(inputFile).on('error', () => child.stdin.end()).pipe(child.stdin)
    else if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function getPod(config, name, signal) {
  const res = await kubectl(config, ['get', 'pod', name, '-o', 'json'], { timeoutMs: 30000, signal })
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

const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) { resolve(); return }
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  signal?.addEventListener('abort', done, { once: true })
})

export function containerRunning(pod, container) {
  return Boolean((pod?.status?.containerStatuses ?? []).find(c => c.name === container)?.state?.running)
}

// ── Files mode: kubectl exec into the collect sidecar ───────────────────────

export function execArgs(podName, container, command, { stdin = false } = {}) {
  return ['exec', ...(stdin ? ['-i'] : []), podName, '-c', container, '--', ...command]
}

/** Extract a gzip tarball from stdin into the workspace (no owner restore). */
export function pushInputsArgs(podName) {
  return execArgs(podName, COLLECT_CONTAINER, ['tar', '-xzof', '-', '-C', WORKSPACE_PATH], { stdin: true })
}

export function markReadyArgs(podName) {
  return execArgs(podName, COLLECT_CONTAINER, ['touch', READY_FILE])
}

export const LIST_FILES_SCRIPT = `cd ${WORKSPACE_PATH} && find . -path ./.git -prune -o \\( -type f -o -type l \\) -print | head -n 100000`

export function listFilesArgs(podName) {
  return execArgs(podName, COLLECT_CONTAINER, ['sh', '-c', LIST_FILES_SCRIPT])
}

/** stdin: newline-separated relative paths; stdout: gzip tarball of them. */
export const PULL_SCRIPT = `cat > ${CTL_PATH}/pull.list && cd ${WORKSPACE_PATH} && tar -czf - -T ${CTL_PATH}/pull.list`

export function pullOutputsArgs(podName) {
  return execArgs(podName, COLLECT_CONTAINER, ['sh', '-c', PULL_SCRIPT], { stdin: true })
}

/** Force-delete a build pod now (cancellation); the Secret is removed by the normal cleanup. */
export function cancelPodArgs(podName) {
  return ['delete', 'pod', podName, '--ignore-not-found', '--wait=false', '--grace-period=0', '--force']
}

/** Parse `find -print` output into workspace-relative paths, dropping anything unsafe. */
export function parseFileList(stdout) {
  return String(stdout).split('\n')
    .map(line => line.replace(/^\.\//, ''))
    .filter(f => f && f !== '.' && !f.startsWith('/') && !f.startsWith('-') && !f.split('/').includes('..') && !f.includes('\\'))
}

/** Helpers bound to one pod, handed to the runner's prepare/collect hooks. */
export function podFiles(config, podName, { signal, tmpDir }) {
  return {
    async list() {
      const res = await kubectl(config, listFilesArgs(podName), { timeoutMs: 120000, signal })
      if (res.code !== 0) throw new Error(`listing workspace files failed: ${res.stderr.trim().slice(0, 300)}`)
      return parseFileList(res.stdout)
    },
    /** Copy the contents of localDir into the pod workspace. Returns false when there was nothing to copy. */
    async push(localDir) {
      if (!existsSync(localDir) || readdirSync(localDir).length === 0) return false
      mkdirSync(tmpDir, { recursive: true })
      const archive = path.join(tmpDir, `${randomUUID()}.tgz`)
      try {
        await createTarball(localDir, ['.'], archive)
        const res = await kubectl(config, pushInputsArgs(podName), { inputFile: archive, timeoutMs: 10 * 60000, signal })
        if (res.code !== 0) throw new Error(`copying inputs into the pod failed: ${res.stderr.trim().slice(0, 300)}`)
        return true
      } finally {
        rmSync(archive, { force: true })
      }
    },
    /** Copy workspace-relative paths out of the pod into localDir. `noLinks` refuses symlinks/hardlinks. */
    async pull(relPaths, localDir, maxBytes, { noLinks = false } = {}) {
      const paths = relPaths.filter(p => !p.includes('\n'))
      if (!paths.length) return 0
      mkdirSync(localDir, { recursive: true })
      mkdirSync(tmpDir, { recursive: true })
      const archive = path.join(tmpDir, `${randomUUID()}.tgz`)
      try {
        const res = await kubectl(config, pullOutputsArgs(podName), {
          input: `${paths.join('\n')}\n`, stdoutFile: archive, maxStdoutBytes: maxBytes, timeoutMs: 10 * 60000, signal,
        })
        if (res.overflow) throw new Error(`outputs exceed the ${Math.round(maxBytes / 1048576)} MB limit`)
        if (res.code !== 0) throw new Error(`copying outputs from the pod failed: ${res.stderr.trim().slice(0, 300)}`)
        await extractTarball(archive, localDir, { noLinks })
        return paths.length
      } finally {
        rmSync(archive, { force: true })
      }
    },
  }
}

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
 * Watch the run while its pod runs: when `shouldCancel()` turns true, abort in-flight kubectl calls and
 * force-delete the pod. Returns { signal, isCancelled(), stop() }.
 */
export function watchCancellation({ config, podName, shouldCancel, onLines, pollMs = 5000, deletePod }) {
  const controller = new AbortController()
  let cancelled = false
  let checking = false
  const remove = deletePod ?? (() => kubectl(config, cancelPodArgs(podName), { timeoutMs: 30000 }))
  const check = async () => {
    if (cancelled || checking) return
    checking = true
    try {
      if (await shouldCancel()) {
        cancelled = true
        onLines(['[k8s] run was cancelled; deleting the build pod'])
        controller.abort()
        await remove()
      }
    } catch { /* transient API error: check again on the next tick */ } finally {
      checking = false
    }
  }
  const timer = shouldCancel ? setInterval(check, pollMs) : null
  timer?.unref?.()
  return { signal: controller.signal, isCancelled: () => cancelled, check, stop: () => { if (timer) clearInterval(timer) } }
}

/**
 * Execute a stage as a pod. `onLines` receives already-masked-by-caller log lines (the caller masks).
 * `shouldCancel` is polled while the pod exists. `files` enables files mode:
 *   { inputs: boolean, prepare?(pod), collect?(pod, exitCode), tmpDir }
 * where `pod` offers list()/push(dir)/pull(paths, dir, maxBytes). prepare runs before the build command
 * starts (inputs), collect after the build container exited and before the pod is deleted.
 * Returns { exitCode, durationMs, cancelled?, collectError? }.
 */
export async function executeK8sStage({ run, stage, runnerId, gitUrl, variables, timeoutMs, onLines, config = k8sConfig(), shouldCancel, files, cancelPollMs = 5000 }) {
  const start = Date.now()
  const name = resourceName(run.id, stage.name)
  const secretName = `${name}-env`.slice(0, 63)
  const labels = resourceLabels({ runId: run.id, stageName: stage.name, runnerId })
  const gitRef = run.commitSha || run.checkoutSha || run.branch
  const secret = buildSecretManifest({ name: secretName, namespace: config.namespace, labels, variables, gitUrl })
  const pod = buildPodManifest({
    name, namespace: config.namespace, labels, secretName, image: stage.image, command: stage.run ?? 'true', gitRef,
    variables, timeoutSeconds: Math.ceil(timeoutMs / 1000), config, files: files ? { inputs: Boolean(files.inputs) } : undefined,
  })
  const deadline = start + timeoutMs
  const watch = watchCancellation({ config, podName: name, shouldCancel, onLines, pollMs: cancelPollMs })
  const { signal } = watch
  const result = extra => ({ durationMs: Date.now() - start, ...extra })
  const cancelledResult = () => result({ exitCode: 130, cancelled: true })
  const helpers = files ? podFiles(config, name, { signal, tmpDir: files.tmpDir ?? path.join(process.env.TMPDIR || '/tmp', 'vyncicd-k8s') }) : null
  let exitCode = 1

  try {
    const created = await kubectl(config, ['create', '-f', '-'], { input: JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [secret, pod] }) })
    if (created.code !== 0) {
      onLines([`[k8s] could not create build pod: ${created.stderr.trim().slice(0, 500)}`])
      return result({ exitCode: 1 })
    }
    onLines([`[k8s] pod ${config.namespace}/${name} created (image ${pod.spec.containers[0].image})`])

    let progress = { state: 'pending' }
    while (Date.now() < deadline && !watch.isCancelled()) {
      const current = await getPod(config, name, signal)
      progress = podProgress(current)
      // In files mode the sidecar must be up too before inputs can be delivered.
      if (progress.state === 'running' && files && !containerRunning(current, COLLECT_CONTAINER)) progress = { state: 'pending' }
      if (progress.state !== 'pending') break
      await sleep(2000, signal)
    }
    if (watch.isCancelled()) return cancelledResult()
    if (progress.state === 'clone_failed') {
      const logs = await kubectl(config, ['logs', name, '-c', 'clone', '--tail=50'], { timeoutMs: 30000 })
      onLines([...logs.stdout.split('\n').filter(Boolean), `[k8s] repository checkout failed (exit ${progress.exitCode})`])
      return result({ exitCode: progress.exitCode || 1 })
    }
    if (progress.state === 'error') {
      onLines([`[k8s] build pod failed to start: ${progress.reason}`])
      return result({ exitCode: 1 })
    }
    if (progress.state === 'pending') {
      onLines([`[k8s] stage timed out after ${timeoutMs}ms waiting for the pod to start`])
      return result({ exitCode: 124 })
    }

    if (files?.inputs) {
      try {
        await files.prepare?.(helpers)
        const ready = await kubectl(config, markReadyArgs(name), { timeoutMs: 30000, signal })
        if (ready.code !== 0) throw new Error(`could not start the build: ${ready.stderr.trim().slice(0, 300)}`)
      } catch (err) {
        if (watch.isCancelled()) return cancelledResult()
        onLines([`[k8s] stage inputs failed: ${err.message}`])
        return result({ exitCode: 1 })
      }
    }

    const remaining = Math.max(1000, deadline - Date.now())
    await kubectl(config, ['logs', '-f', name, '-c', 'build'], { timeoutMs: remaining, onLine: line => onLines([line]), signal })

    while (Date.now() < deadline && !watch.isCancelled()) {
      progress = podProgress(await getPod(config, name, signal))
      if (progress.state === 'done' || progress.state === 'error') break
      await sleep(2000, signal)
    }
    if (watch.isCancelled()) return cancelledResult()
    let collectError
    if (progress.state === 'done') {
      exitCode = progress.exitCode
      if (progress.reason === 'OOMKilled') onLines(['[k8s] build container was OOMKilled'])
      if (files?.collect) {
        try {
          const collectDeadline = Math.max(deadline, Date.now() + 120000)
          while (!containerRunning(await getPod(config, name, signal), COLLECT_CONTAINER)) {
            if (watch.isCancelled()) return cancelledResult()
            if (Date.now() > collectDeadline) throw new Error('the collect sidecar is not running')
            await sleep(2000, signal)
          }
          await files.collect(helpers, exitCode)
        } catch (err) {
          if (watch.isCancelled()) return cancelledResult()
          collectError = err.message
          onLines([`[k8s] collecting outputs failed: ${err.message}`])
        }
      }
    } else if (progress.state === 'error') {
      onLines([`[k8s] build pod failed: ${progress.reason}`])
    } else {
      onLines([`[k8s] stage timed out after ${timeoutMs}ms`])
      exitCode = 124
    }
    return result({ exitCode, ...(collectError ? { collectError } : {}) })
  } finally {
    watch.stop()
    await deleteStageResources(config, { podName: name, secretName }).catch(() => {})
  }
}
