#!/usr/bin/env node
/**
 * VynCICD Runner Agent
 *
 * Standalone Node.js process that:
 *  1. Polls /api/runs?status=pending every POLL_INTERVAL_MS
 *  2. Claims a run by immediately patching it to 'running'
 *  3. Executes each stage in sequence using Docker or shell
 *  4. Reports stage status + logs back via /api/runs/:id/stage and /api/runs/:id/logs
 *  5. Supports stage types: run, build, scan (Trivy), deploy (kubectl)
 *
 * Usage: node runner.mjs
 * Env vars (all have defaults):
 *   VYNCICD_URL           — base URL of the app (default: http://localhost:3050)
 *   RUNNER_SECRET         — must match RUNNER_SECRET / VYNCICD_SECRET on server
 *   POLL_INTERVAL_MS      — poll frequency (default: 5000)
 *   KUBECONFIG            — kubeconfig exposed to shell stages (default: /home/labcicd/kubeconfig/cicd.yaml);
 *                           deploy stages use the cluster registered for their environment instead
 *   REGISTRY_URL          — Docker registry (default: localhost:5050)
 *   RUNNER_WORKSPACE      — temp build dir (default: /tmp/vyncicd-runner)
 *   MAX_STAGE_TIMEOUT_MS  — stage timeout (default: 300000 = 5 min)
 *   GITEA_URL / GITEA_TOKEN — clone source fallback; Settings > Repositories > Gitea takes precedence
 *   RUNNER_ID             — stable runner id shown on the Runners page (default: hostname)
 *   RUNNER_LABELS         — comma-separated labels; runs requiring other labels are never claimed
 *   RUNNER_STAGE_CONCURRENCY — parallel stages per DAG run (default: 4)
 *   RUNNER_ARTIFACT_MAX_MB — max compressed artifact size per stage (default: 200)
 *   RUNNER_CACHE_DIR      — dependency cache dir (default: <RUNNER_WORKSPACE>/../runner-cache)
 *   RUNNER_CACHE_MAX_MB   — cache size before LRU pruning (default: 2048)
 *   RUNNER_K8S_ENABLED    — "true" to run `executor: kubernetes` stages as pods (adds the "kubernetes" label)
 *   RUNNER_K8S_KUBECONFIG / RUNNER_K8S_NAMESPACE / RUNNER_K8S_GIT_IMAGE — see ops/k8s-runner/README.md
 *   RUNNER_COSIGN_TLOG    — "true" to upload signatures to / verify against the Rekor transparency log
 *   RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY — "true" for cosign against plain-HTTP registries
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { executeSecurityScans } from './security-scan.mjs'
import { giteaCloneSource } from './gitea-source.mjs'
import { executeDeployStage } from './deploy-stage.mjs'
import { executeK8sStage, garbageCollect, k8sConfig } from './k8s-executor.mjs'
import { pruneCache, restoreCache, restoreStageArtifacts, saveCache, uploadFile, uploadJunitReports, uploadStageArtifacts } from './workspace-files.mjs'
import { runK8sStageWithFiles } from './k8s-files.mjs'
import { isDagRun, readyStages, runnerLabels, stagesToRestore } from './stage-scheduler.mjs'
import { IMAGE_REFS_FILE, SIGNING_SECRETS, pinRefs, runSupplyChain, verifyBeforeDeploy, wantsSupplyChain, withoutSigningSecrets } from './supply-chain.mjs'

const execFileAsync = promisify(execFile)

const BASE_URL          = process.env.VYNCICD_URL          ?? 'http://localhost:3050'
const RUNNER_SECRET     = process.env.RUNNER_SECRET        ?? process.env.VYNCICD_SECRET ?? ''
const POLL_INTERVAL_MS  = Number(process.env.POLL_INTERVAL_MS ?? '5000')
const KUBECONFIG        = process.env.KUBECONFIG           ?? '/home/labcicd/kubeconfig/cicd.yaml'
const REGISTRY_URL      = process.env.REGISTRY_URL         ?? 'localhost:5050'
const WORKSPACE         = process.env.RUNNER_WORKSPACE     ?? '/tmp/vyncicd-runner'
const MAX_STAGE_MS      = Number(process.env.MAX_STAGE_TIMEOUT_MS ?? '300000')
const RUNNER_VERSION    = '2.0.0'
const RUNNER_ID         = (process.env.RUNNER_ID || os.hostname()).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100) || 'runner'
const K8S_ENABLED       = process.env.RUNNER_K8S_ENABLED === 'true' || !!process.env.RUNNER_K8S_KUBECONFIG
const ALLOW_UNTRUSTED_HOST = process.env.RUNNER_ALLOW_UNTRUSTED_HOST === 'true'
const LABELS            = runnerLabels(process.env.RUNNER_LABELS, K8S_ENABLED)
const STAGE_CONCURRENCY = Math.max(1, Number(process.env.RUNNER_STAGE_CONCURRENCY ?? '4') || 4)
const ARTIFACT_MAX_BYTES = Math.max(1, Number(process.env.RUNNER_ARTIFACT_MAX_MB ?? '200') || 200) * 1024 * 1024
const CACHE_DIR         = process.env.RUNNER_CACHE_DIR || path.join(WORKSPACE, '..', 'runner-cache')
const CACHE_MAX_BYTES   = Math.max(1, Number(process.env.RUNNER_CACHE_MAX_MB ?? '2048') || 2048) * 1024 * 1024
const HEARTBEAT_MS      = 15000

// Ensure workspace dir
mkdirSync(WORKSPACE, { recursive: true })

const HEADERS = {
  'Content-Type': 'application/json',
  'x-runner-token': RUNNER_SECRET,
}

// Track which run IDs are currently being processed (prevent double-claiming)
const inFlight = new Set()
let cachedSettings = null
let cachedSettingsAt = 0

// ── API helpers ───────────────────────────────────────────────────────────────

async function apiFetch(path, opts = {}) {
  const url = `${BASE_URL}${path}`
  const res = await fetch(url, { ...opts, headers: { ...HEADERS, ...(opts.headers ?? {}) } })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err = new Error(`API ${opts.method ?? 'GET'} ${path} → ${res.status}: ${text}`)
    err.status = res.status
    try { err.code = JSON.parse(text).code } catch { /* non-JSON error body */ }
    throw err
  }
  return res.json()
}

async function patchRun(id, patch) {
  return apiFetch(`/api/runs/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })
}

/** Raw fetch with the runner token, for binary artifact transfers. */
function rawApi(apiPath, init = {}) {
  return fetch(`${BASE_URL}${apiPath}`, { ...init, headers: { 'x-runner-token': RUNNER_SECRET, ...(init.headers ?? {}) } })
}

/** Per-processRun bookkeeping: stages executed here, artifact restores in progress, scratch dir. */
function newSession(workDir = path.join(WORKSPACE, `session-${Date.now()}`)) {
  // executed: stages whose outputs are in this workspace; remote: stages that ran in build pods this session.
  return { executed: new Set(), remote: new Set(), restores: new Map(), tmpDir: `${workDir}.tmp` }
}

async function reportStage(runId, stageName, update) {
  return apiFetch(`/api/runs/${runId}/stage`, { method: 'POST', body: JSON.stringify({ stage: stageName, ...update }) })
}

async function pushLogs(runId, stageName, lines) {
  if (!lines.length) return
  return apiFetch(`/api/runs/${runId}/logs`, { method: 'POST', body: JSON.stringify({ stage: stageName, lines }) })
}

/** True when a user cancelled the run (POST /api/runs/:id/cancel). Errors count as "not cancelled". */
async function runCancelled(runId) {
  const run = await apiFetch(`/api/runs/${encodeURIComponent(runId)}`).catch(() => null)
  return run?.status === 'cancelled'
}

async function getRuntimeSettings() {
  if (cachedSettings && Date.now() - cachedSettingsAt < 30000) return cachedSettings
  try {
    cachedSettings = await apiFetch('/api/runner/settings')
    cachedSettingsAt = Date.now()
  } catch (err) {
    console.error(`[runner] settings fetch error: ${err.message}`)
    if (!cachedSettings) throw err
  }
  return cachedSettings
}

// ── CI env vars & template resolution ────────────────────────────────────────

/**
 * Build the CI environment variables for a given run.
 * These are injected into every shell stage command.
 */
// Never hand runner/server credentials to stage commands (repository code runs there). Cluster
// credentials are only given to deploy stages (see ciEnv), not to arbitrary build/test commands.
const CHILD_ENV_DENYLIST = new Set([
  'RUNNER_SECRET', 'VYNCICD_SECRET', 'VYNCICD_ENCRYPTION_KEY', 'VYNCICD_DATABASE_URL', 'GITEA_TOKEN',
  'KUBECONFIG', 'RUNNER_K8S_KUBECONFIG', ...SIGNING_SECRETS,
])

/** Plain CI variables (no inherited process env) — also what Kubernetes build pods receive. */
function ciVars(run) {
  const repoSlug = run.repoFullName.replace('/', '-')
  const K8S_REGISTRY = process.env.K8S_REGISTRY_URL ?? 'cicd-registry:5000'
  return {
    CI: 'true',
    COMMIT: run.commit,
    BRANCH: run.branch,
    REPO_FULL: run.repoFullName,
    REPO_SLUG: repoSlug,
    REGISTRY: REGISTRY_URL,
    IMAGE: `${REGISTRY_URL}/${run.repoFullName}:${run.commit}`,
    K8S_IMAGE: `${K8S_REGISTRY}/${run.repoFullName}:${run.commit}`,
  }
}

function ciEnv(run, stage) {
  const repoSlug = run.repoFullName.replace('/', '-')
  const image = `${REGISTRY_URL}/${run.repoFullName}:${run.commit}`
  // For K8s manifest: use the registry's internal Docker-network name
  // k3d creates the registry as cicd-registry (accessible inside cluster as cicd-registry:5000)
  const K8S_REGISTRY = process.env.K8S_REGISTRY_URL ?? 'cicd-registry:5000'
  const k8sImage = `${K8S_REGISTRY}/${run.repoFullName}:${run.commit}`
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !CHILD_ENV_DENYLIST.has(key)))
  return {
    ...inherited,
    CI: 'true',
    COMMIT: run.commit,
    BRANCH: run.branch,
    REPO_FULL: run.repoFullName,
    REPO_SLUG: repoSlug,
    REGISTRY: REGISTRY_URL,
    IMAGE: image,
    K8S_IMAGE: k8sImage,
    ...(stage?.type === 'deploy' ? { KUBECONFIG } : {}),
  }
}

/**
 * Resolve ${VAR} template tokens in a string using the ciEnv map.
 */
function resolveTemplate(str, env) {
  return str.replace(/\$\{([^}]+)\}/g, (_, key) => env[key] ?? `\${${key}}`)
}

/** Returns a function that replaces secret values (and each line of multi-line values) with ***. */
function secretMasker(values) {
  const needles = Array.from(new Set(values.flatMap(v => [v, ...String(v).split(/\r?\n/).map(p => p.trim())])
    .filter(v => typeof v === 'string' && v.length >= 4))).sort((a, b) => b.length - a.length)
  return line => needles.reduce((out, v) => out.split(v).join('***'), String(line))
}

// ── Stage executors ───────────────────────────────────────────────────────────

/**
 * Run a shell command, stream stdout/stderr back as log lines.
 * Returns { exitCode, durationMs }.
 */
function runCommand(cmd, args, opts, onLines, timeoutMs = MAX_STAGE_MS) {
  return new Promise((resolve) => {
    const start = Date.now()
    const child = spawn(cmd, args, { shell: false, ...opts })

    function onData(data) {
      const text = data.toString()
      const batch = text.split('\n').filter(l => l.length > 0)
      onLines(batch)
    }

    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      onLines(['[runner] stage timed out after ' + timeoutMs + 'ms'])
    }, timeoutMs)

    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, durationMs: Date.now() - start })
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      onLines([`[runner] spawn error: ${err.message}`])
      resolve({ exitCode: 1, durationMs: Date.now() - start })
    })
  })
}

async function executeStage(run, stage, workDir, settings, session = newSession()) {
  const { name, type } = stage
  const runId = run.id
  const startedAt = new Date().toISOString()
  const logBuffer = []
  let flushTimer
  let mask = line => line

  async function flush() {
    if (!logBuffer.length) return
    const batch = logBuffer.splice(0)
    await pushLogs(runId, name, batch).catch(e => console.error(`[runner] log push error: ${e.message}`))
  }

  function onLines(rawLines) {
    const lines = rawLines.map(mask)
    logBuffer.push(...lines)
    lines.forEach(l => console.log(`  [${name}] ${l}`))
    if (!flushTimer) flushTimer = setInterval(() => flush(), 2000)
  }

  try {
    await reportStage(runId, name, { status: 'running', startedAt })
  } catch (err) {
    if (err.status === 409 && err.code === 'approval_required') {
      console.log(`[runner] stage=${name} is waiting for approval; releasing run ${runId}`)
      return { status: 'awaiting_approval', exitCode: 0 }
    }
    if (err.status === 409 && err.code === 'approval_rejected') return { status: 'cancelled', exitCode: 0 }
    if (err.status === 409 && err.code === 'policy_denied') {
      // The server already failed the stage and logged the reasons; a policy decision is never retried.
      let reasons = []
      try { reasons = JSON.parse(err.message.slice(err.message.indexOf('{'))).reasons ?? [] } catch { /* no JSON body */ }
      console.log(`[runner] stage=${name} denied by deploy policy${reasons.length ? `: ${reasons.join('; ')}` : ''}`)
      return { status: 'failed', exitCode: 1, policyDenied: true, error: `Deploy stage "${name}" denied by policy${reasons[0] ? `: ${reasons[0]}` : ''}` }
    }
    if (err.status === 409 && err.code === 'run_not_active' && await runCancelled(runId)) return { status: 'cancelled', exitCode: 0 }
    throw err
  }
  console.log(`[runner] stage=${name} type=${type} starting`)

  let exitCode = 0
  let durationMs = 0
  let skipped = false
  let scanBlock = null
  let deploymentReport
  const timeoutMs = Math.max(1000, Number(stage.timeoutMinutes ?? settings.defaultTimeoutMinutes) * 60000)
  let stageSecrets = {}
  let cacheState = null
  let cancelled = false
  let k8sFiles = null
  const shellStage = type === 'run' || type === 'test' || type === 'build'
  // Fork pull requests run untrusted code: on the host it could read the runner's own credentials
  // (/proc/$PPID/environ, kubeconfig), so it goes to an isolated build pod or is refused.
  const onK8s = shellStage && (stage.executor === 'kubernetes' || (run.untrusted === true && K8S_ENABLED))

  try {
    if (run.untrusted === true && shellStage && !onK8s && !ALLOW_UNTRUSTED_HOST) {
      throw new Error('fork pull request builds need the Kubernetes executor (RUNNER_K8S_ENABLED=true) on this runner; set RUNNER_ALLOW_UNTRUSTED_HOST=true to run them on the host (unsafe)')
    }
    // Secrets are released per stage, only after the server accepted this stage as running (gate passed).
    // A failed fetch fails the stage rather than running it without its secrets.
    stageSecrets = (await apiFetch(`/api/runner/vault?runId=${encodeURIComponent(runId)}&stage=${encodeURIComponent(name)}`)).variables ?? {}
    // Signing keys are only handed to cosign, never to the build command or build pods.
    const env = { ...ciEnv(run, stage), ...withoutSigningSecrets(stageSecrets), VYNCICD_IMAGE_REFS_FILE: path.join(workDir, IMAGE_REFS_FILE) }
    mask = secretMasker(Object.values(stageSecrets))

    if (!onK8s) {
      // Outputs of earlier stages that ran in another session (e.g. before an approval gate), or in a build
      // pod, that this stage needs; restored once per session even when parallel stages share them.
      for (const dep of stagesToRestore(run, name, session.executed, { executedElsewhere: session.remote })) {
        if (!session.restores.has(dep)) {
          session.restores.set(dep, restoreStageArtifacts(rawApi, { run, stageNames: [dep], workDir, tmpDir: session.tmpDir }))
        }
        onLines(await session.restores.get(dep))
      }
      if (stage.cache?.key && stage.cache.paths?.length) {
        try {
          cacheState = await restoreCache({ cacheDir: CACHE_DIR, run, stage, workDir, env })
          onLines([cacheState.hit ? `[cache] restored ${cacheState.key}` : `[cache] miss for ${cacheState.key}`])
        } catch (err) {
          onLines([`[cache] restore failed: ${err.message}`])
        }
      }
    }

    if (onK8s) {
      if (!K8S_ENABLED) throw new Error('stage requires the Kubernetes executor but RUNNER_K8S_ENABLED is not set on this runner')
      const { url: gitUrl } = giteaCloneSource(settings, process.env, run.repoFullName)
      // Each pod starts from a fresh clone, so every dependency's artifacts are restored into it.
      const deps = stagesToRestore(run, name, new Set(), { executedElsewhere: new Set([...session.executed, ...session.remote]) })
      k8sFiles = await runK8sStageWithFiles({
        run, stage, deps, api: rawApi, cacheDir: CACHE_DIR, tmpDir: session.tmpDir, env, onLines,
        maxBytes: ARTIFACT_MAX_BYTES + CACHE_MAX_BYTES,
        execute: extra => executeK8sStage({
          run, stage, runnerId: RUNNER_ID, gitUrl, timeoutMs, onLines,
          variables: { ...ciVars(run), ...withoutSigningSecrets(stageSecrets) },
          shouldCancel: () => runCancelled(runId),
          ...extra,
        }),
      })
      const result = k8sFiles.result
      exitCode = result.exitCode
      durationMs = result.durationMs
      cacheState = k8sFiles.cacheState
      cancelled = result.cancelled === true
      // Declared artifacts that could not be copied out fail the stage, as an upload failure does on the host.
      if (result.collectError && exitCode === 0 && stage.artifacts?.paths?.length) exitCode = 1

    } else if (type === 'run' || type === 'test' || type === 'build') {
      const shellCmd = stage.run ?? `echo "no run command for ${name}"`
      const result = await runCommand('bash', ['-c', shellCmd], { cwd: workDir, env }, onLines, timeoutMs)
      exitCode = result.exitCode
      durationMs = result.durationMs
      if (exitCode === 0 && wantsSupplyChain(stage)) {
        const started = Date.now()
        await runSupplyChain({
          run, stage, workDir, tmpDir: session.tmpDir, onLines, apiFetch, rawApi, uploadFile, runnerId: RUNNER_ID, resolveTemplate,
          env: { ...env, ...Object.fromEntries(SIGNING_SECRETS.filter(k => stageSecrets[k] !== undefined).map(k => [k, stageSecrets[k]])) },
        })
        durationMs += Date.now() - started
      }

    } else if (type === 'scan') {
      const result = await executeSecurityScans({
        run, stage, workDir, settings, env, timeoutMs, runCommand, onLines,
        reportScan: scan => apiFetch('/api/security', { method: 'POST', body: JSON.stringify(scan) }),
      })
      exitCode = result.exitCode
      durationMs = result.durationMs
      skipped = result.skipped
      if (result.policyBlocked) scanBlock = result.error

    } else if (type === 'deploy') {
      const resolveTarget = environment => apiFetch(`/api/runner/deploy-target?environment=${encodeURIComponent(environment)}`)
      // Verify signatures/provenance of every digest this stage deploys before anything is applied.
      const target = await resolveTarget(stage.environment ?? run.environment ?? '').catch(() => null)
      const verified = target?.ok
        ? await verifyBeforeDeploy({ run, stage, target, secrets: stageSecrets, onLines, apiFetch, tmpDir: session.tmpDir, env })
        : { images: [] }
      const result = await executeDeployStage({
        run: verified.images.length ? { ...run, verifiedImages: pinRefs(verified.images, env) } : run,
        stage, workDir, env, timeoutMs, runCommand, onLines, resolveTemplate, resolveTarget,
      })
      exitCode = result.exitCode
      durationMs = result.durationMs
      deploymentReport = result.deployment

    } else if (type === 'notify') {
      onLines([`[notify] stage type "notify" — notification sent (stub)`])
      exitCode = 0

    } else if (type === 'manual') {
      onLines([`[manual] approval granted, continuing`])
      exitCode = 0

    } else {
      onLines([`[runner] unknown stage type "${type}", skipping`])
      exitCode = 0
    }

  } catch (err) {
    onLines([`[runner] stage error: ${err.message}`])
    exitCode = 1
  }

  // Post-stage outputs are uploaded while the stage is still "running" on the server. Test reports are
  // collected even from failing stages; artifacts and cache only from successful ones. Kubernetes stages
  // upload from the directory their outputs were copied into.
  const filesDir = onK8s ? k8sFiles?.filesDir : workDir
  if (filesDir && !cancelled) {
    if (stage.reports?.junit) {
      try { onLines(await uploadJunitReports(rawApi, { run, stage, workDir: filesDir })) } catch (err) { onLines([`[reports] upload failed: ${err.message}`]) }
    }
    if (exitCode === 0 && !skipped && stage.artifacts?.paths?.length) {
      try {
        const line = await uploadStageArtifacts(rawApi, { run, stage, workDir: filesDir, tmpDir: session.tmpDir, maxBytes: ARTIFACT_MAX_BYTES })
        if (line) onLines([line])
      } catch (err) {
        onLines([`[artifacts] upload failed: ${err.message}`])
        exitCode = 1
      }
    }
    // Untrusted (fork) runs may read the cache but never write it, so they cannot poison trusted builds.
    if (exitCode === 0 && cacheState && !cacheState.hit && run.untrusted !== true) {
      try {
        onLines([await saveCache({ cacheDir: CACHE_DIR, run, stage, workDir: filesDir, id: cacheState.id, key: cacheState.key, maxBytes: CACHE_MAX_BYTES })])
        const removed = pruneCache(CACHE_DIR, CACHE_MAX_BYTES)
        if (removed) onLines([`[cache] pruned ${removed} old entr${removed === 1 ? 'y' : 'ies'}`])
      } catch (err) {
        onLines([`[cache] save failed: ${err.message}`])
      }
    }
  }
  k8sFiles?.cleanup()
  ;(onK8s ? session.remote : session.executed).add(name)
  clearInterval(flushTimer)
  await flush()

  if (cancelled) {
    console.log(`[runner] stage=${name} cancelled`)
    return { status: 'cancelled', exitCode: 130 }
  }

  const finishedAt = new Date().toISOString()
  const status = skipped ? 'skipped' : (exitCode === 0 ? 'success' : (stage.allowFailure ? 'skipped' : 'failed'))

  try {
    await reportStage(runId, name, {
      status,
      finishedAt,
      durationMs,
      exitCode,
      ...(deploymentReport && (status === 'success' || (status === 'failed' && deploymentReport.progressive)) ? { deployment: deploymentReport } : {}),
    })
  } catch (err) {
    if (err.status === 409 && err.code === 'run_not_active' && await runCancelled(runId)) return { status: 'cancelled', exitCode }
    throw err
  }

  console.log(`[runner] stage=${name} status=${status} exitCode=${exitCode} duration=${durationMs}ms`)
  if (status === 'failed' && scanBlock) return { status, exitCode, policyDenied: true, error: scanBlock }
  return { status, exitCode }
}

// ── Clone or update repo ──────────────────────────────────────────────────────

async function prepareWorkdir(run, settings) {
  const safeId = run.id.replace(/[^a-z0-9-]/gi, '')
  const workDir = path.join(WORKSPACE, safeId)

  const { url: repoUrl, publicUrl, redact } = giteaCloneSource(settings, process.env, run.repoFullName)

  if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true })
  mkdirSync(workDir, { recursive: true })

  console.log(`[runner] cloning ${run.repoFullName} branch=${run.branch}`)
  try {
    await execFileAsync('git', [
      'clone', '--depth=1', '--branch', run.branch, repoUrl, workDir
    ], { timeout: 60000 })
    console.log(`[runner] clone ok → ${workDir}`)
  } catch (err) {
    // A pull request from a fork has no source branch in the base repository: clone the target
    // branch instead and fetch the pinned head commit below.
    const fallback = run.pullRequest?.targetBranch && run.commitSha ? run.pullRequest.targetBranch : null
    try {
      if (!fallback) throw err
      rmSync(workDir, { recursive: true, force: true })
      await execFileAsync('git', ['clone', '--depth=1', '--branch', fallback, repoUrl, workDir], { timeout: 60000 })
      console.log(`[runner] clone ok (pull request target ${fallback}) → ${workDir}`)
    } catch {
      console.warn(`[runner] clone failed: ${redact(err.message)} — running stages without repo`)
      return workDir
    }
  }
  await execFileAsync('git', ['remote', 'set-url', 'origin', publicUrl], { cwd: workDir })

  // Build the exact commit: the webhook SHA, or the SHA pinned on first checkout (so a run
  // resumed after an approval gate never picks up commits pushed while it waited).
  const pinned = run.commitSha || run.checkoutSha
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workDir })
  const head = stdout.trim()
  if (pinned && head !== pinned) {
    try {
      try {
        await execFileAsync('git', ['fetch', '--depth=1', repoUrl, pinned], { cwd: workDir, timeout: 60000 })
      } catch (err) {
        const prRef = run.pullRequest?.number
          ? (run.provider === 'gitlab' ? `refs/merge-requests/${run.pullRequest.number}/head` : `refs/pull/${run.pullRequest.number}/head`)
          : null
        if (!prRef) throw err
        await execFileAsync('git', ['fetch', '--depth=1', repoUrl, prRef], { cwd: workDir, timeout: 60000 })
      }
      await execFileAsync('git', ['checkout', '--detach', pinned], { cwd: workDir })
      console.log(`[runner] checked out pinned commit ${pinned.slice(0, 12)}`)
    } catch (err) {
      throw new Error(`Commit ${pinned.slice(0, 12)} could not be checked out: ${redact(err.message)}`)
    }
  } else if (!pinned && /^[0-9a-f]{40,64}$/.test(head)) {
    await patchRun(run.id, { status: 'running', checkoutSha: head })
  }

  return workDir
}

// ── Run processor ─────────────────────────────────────────────────────────────

async function processRun(run, settings) {
  if (inFlight.has(run.id)) return
  inFlight.add(run.id)

  console.log(`\n[runner] ▶ claimed run ${run.id} (${run.pipelineName}) branch=${run.branch} commit=${run.commit}`)
  let workDir = null
  let session = newSession()

  try {
    // The run was atomically claimed (status running, claimedBy this runner) by /api/runner/claim.
    workDir = await prepareWorkdir(run, settings)
    session = newSession(workDir)

    if (isDagRun(run)) {
      await processDagRun(run, settings, workDir, session)
      return
    }

    for (const stage of run.stages) {
      if (stage.status === 'success' || stage.status === 'skipped') continue

      const result = await runStageWithRetries(run, stage, workDir, settings, session)

      // Gated stage: the server parked the run until someone approves or rejects it
      if (result.status === 'awaiting_approval' || result.status === 'cancelled') return

      // Stop pipeline on failure (unless allowFailure)
      if (result.status === 'failed') {
        // Mark remaining stages as skipped
        const remainingIdx = run.stages.indexOf(stage) + 1
        for (let i = remainingIdx; i < run.stages.length; i++) {
          await reportStage(run.id, run.stages[i].name, {
            status: 'skipped',
            finishedAt: new Date().toISOString(),
          })
        }
        await patchRun(run.id, {
          status: 'failed',
          error: result.error ?? `Stage "${stage.name}" failed with exit code ${result.exitCode}`,
          finishedAt: new Date().toISOString(),
        })
        return
      }
    }

    await patchRun(run.id, { status: 'success', finishedAt: new Date().toISOString() })
    console.log(`[runner] ✓ run ${run.id} succeeded`)

  } catch (err) {
    console.error(`[runner] ✗ run ${run.id} error: ${err.message}`)
    await patchRun(run.id, {
      status: 'failed',
      error: err.message,
      finishedAt: new Date().toISOString(),
    }).catch(() => {})
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true })
    rmSync(session.tmpDir, { recursive: true, force: true })
    inFlight.delete(run.id)
  }
}

async function runStageWithRetries(run, stage, workDir, settings, session) {
  const maxAttempts = Math.max(1, Number(stage.retryCount ?? settings.defaultRetryCount) + 1)
  let result
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    result = await executeStage(run, stage, workDir, settings, session)
    if (result.status !== 'failed' || result.policyDenied || attempt === maxAttempts) break
    await reportStage(run.id, stage.name, { status: 'pending', retries: attempt })
    console.log(`[runner] retrying stage=${stage.name} attempt=${attempt + 1}/${maxAttempts}`)
  }
  return result
}

/**
 * DAG runs: start every stage whose dependencies finished (success/skipped), up to RUNNER_STAGE_CONCURRENCY
 * at once, in one shared workspace. A failure stops new stages from starting; in-flight ones finish and the
 * rest are reported skipped. Stages parked on an approval gate block only their dependants; once nothing
 * else can run the runner re-checks the gate and either continues or releases the run to be re-claimed.
 */
async function processDagRun(run, settings, workDir, session) {
  const byName = new Map(run.stages.map(s => [s.name, s]))
  const state = new Map(run.stages.map(s => [s.name, s.status === 'success' || s.status === 'skipped' ? s.status : 'pending']))
  const parked = new Set()
  const running = new Map()
  let failure = null
  let cancelled = false

  for (;;) {
    if (!failure && !cancelled) {
      for (const name of readyStages(run, state, parked)) {
        if (running.size >= STAGE_CONCURRENCY) break
        state.set(name, 'running')
        running.set(name, runStageWithRetries(run, byName.get(name), workDir, settings, session).then(
          result => ({ name, result }),
          err => ({ name, result: err.status === 409 && err.code === 'run_not_active' ? { status: 'cancelled' } : { status: 'failed', exitCode: 1, error: err.message } }),
        ))
      }
    }

    if (running.size) {
      const { name, result } = await Promise.race(running.values())
      running.delete(name)
      if (result.status === 'awaiting_approval') {
        state.set(name, 'pending')
        parked.add(name)
      } else if (result.status === 'cancelled') {
        state.set(name, 'cancelled')
        cancelled = true
      } else {
        state.set(name, result.status)
        if (result.status === 'failed' && !failure) failure = { name, ...result }
      }
      continue
    }

    if (cancelled) return
    if (failure) {
      for (const [name, status] of state) {
        if (status !== 'pending') continue
        await reportStage(run.id, name, { status: 'skipped', finishedAt: new Date().toISOString() })
          .catch(err => console.error(`[runner] could not skip ${name}: ${err.message}`))
      }
      await patchRun(run.id, {
        status: 'failed',
        error: failure.error ?? `Stage "${failure.name}" failed with exit code ${failure.exitCode}`,
        finishedAt: new Date().toISOString(),
      }).catch(err => console.error(`[runner] could not mark run ${run.id} failed: ${err.message}`))
      return
    }
    if (parked.size) {
      // Gates decided while other branches were running can be continued without giving up the claim.
      const fresh = await apiFetch(`/api/runs/${encodeURIComponent(run.id)}`).catch(() => null)
      const stillOurs = fresh && fresh.status === 'running' && fresh.claimedBy === run.claimedBy && fresh.claimedAt === run.claimedAt
      const approved = stillOurs
        ? [...parked].filter(name => fresh.stages.find(s => s.name === name)?.approval?.status === 'approved')
        : []
      if (!approved.length) {
        console.log(`[runner] run ${run.id} waiting for approval of ${[...parked].join(', ')}; releasing`)
        return
      }
      for (const name of approved) {
        parked.delete(name)
        Object.assign(byName.get(name), { approval: fresh.stages.find(s => s.name === name).approval })
      }
      continue
    }
    if ([...state.values()].some(s => s === 'pending')) {
      // Unreachable stages (should not happen for validated graphs) — fail loudly rather than hang.
      await patchRun(run.id, { status: 'failed', error: 'Some stages could never become ready.', finishedAt: new Date().toISOString() }).catch(() => {})
      return
    }
    try {
      await patchRun(run.id, { status: 'success', finishedAt: new Date().toISOString() })
      console.log(`[runner] ✓ run ${run.id} succeeded`)
    } catch (err) {
      if (err.status !== 409) throw err
      console.log(`[runner] run ${run.id} not completed by runner: ${err.message}`)
    }
    return
  }
}

// ── Main poll loop ────────────────────────────────────────────────────────────

let claimUnsupported = false

async function claimRuns(max) {
  if (!claimUnsupported) {
    try {
      const { runs } = await apiFetch('/api/runner/claim', {
        method: 'POST',
        body: JSON.stringify({ runnerId: RUNNER_ID, labels: LABELS, max, hostname: os.hostname(), version: RUNNER_VERSION, capacity: max + inFlight.size, running: inFlight.size }),
      })
      return runs ?? []
    } catch (err) {
      if (err.status !== 404) throw err
      claimUnsupported = true
      console.warn('[runner] server has no /api/runner/claim; falling back to legacy polling')
    }
  }
  // Legacy servers: pick pending runs and claim them by patching to running.
  const runs = (await apiFetch(`/api/runs?status=pending&executionMode=native&limit=5`))
    .filter(run => (run.executionMode ?? 'native') === 'native')
    .slice(0, max)
  for (const run of runs) await patchRun(run.id, { status: 'running' })
  return runs
}

async function poll() {
  try {
    const settings = await getRuntimeSettings()
    const capacity = Math.max(0, Number(settings.buildConcurrency) - inFlight.size)
    if (!capacity) return
    const runs = await claimRuns(capacity)
    for (const run of runs) {
      // Fire and forget — each run processed concurrently
      processRun(run, settings).catch(err => console.error(`[runner] unhandled: ${err.message}`))
    }
  } catch (err) {
    console.error(`[runner] poll error: ${err.message}`)
  }
}

async function heartbeat() {
  try {
    const settings = cachedSettings ?? {}
    await apiFetch('/api/runner/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        runnerId: RUNNER_ID, labels: LABELS, hostname: os.hostname(), version: RUNNER_VERSION,
        capacity: Number(settings.buildConcurrency) || 0, running: inFlight.size,
      }),
    })
  } catch (err) {
    if (err.status !== 404) console.error(`[runner] heartbeat error: ${err.message}`)
  }
}

console.log(`[runner] VynCICD Runner Agent starting`)
console.log(`[runner]   RUNNER_ID:     ${RUNNER_ID}`)
console.log(`[runner]   LABELS:        ${LABELS.join(', ') || '(none)'}`)
console.log(`[runner]   BASE_URL:      ${BASE_URL}`)
console.log(`[runner]   POLL_INTERVAL: ${POLL_INTERVAL_MS}ms`)
console.log(`[runner]   KUBECONFIG:    ${KUBECONFIG} (deploy stages only)`)
console.log(`[runner]   WORKSPACE:     ${WORKSPACE}`)
console.log(`[runner]   CACHE_DIR:     ${CACHE_DIR}`)
console.log(`[runner]   REGISTRY_URL:  ${REGISTRY_URL}`)
if (K8S_ENABLED) console.log(`[runner]   K8S NAMESPACE: ${k8sConfig().namespace}`)

async function start() {
  if (K8S_ENABLED) {
    // Pods/secrets labelled with this runner id can only be leftovers from a previous crash.
    const gc = await garbageCollect(k8sConfig(), RUNNER_ID)
    if (gc.code !== 0) console.warn(`[runner] k8s garbage collection failed: ${gc.stderr.trim()}`)
    else if (gc.stdout.trim()) console.log(`[runner] k8s garbage collection: ${gc.stdout.trim().replace(/\n/g, '; ')}`)
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () => {
        console.log(`[runner] ${signal}: cleaning up build pods`)
        garbageCollect(k8sConfig(), RUNNER_ID).finally(() => process.exit(0))
      })
    }
  }
  await heartbeat()
  poll()
  setInterval(poll, POLL_INTERVAL_MS)
  setInterval(heartbeat, HEARTBEAT_MS)
}

start()
