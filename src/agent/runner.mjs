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
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { executeSecurityScans } from './security-scan.mjs'
import { giteaCloneSource } from './gitea-source.mjs'
import { executeDeployStage } from './deploy-stage.mjs'

const execFileAsync = promisify(execFile)

const BASE_URL          = process.env.VYNCICD_URL          ?? 'http://localhost:3050'
const RUNNER_SECRET     = process.env.RUNNER_SECRET        ?? process.env.VYNCICD_SECRET ?? ''
const POLL_INTERVAL_MS  = Number(process.env.POLL_INTERVAL_MS ?? '5000')
const KUBECONFIG        = process.env.KUBECONFIG           ?? '/home/labcicd/kubeconfig/cicd.yaml'
const REGISTRY_URL      = process.env.REGISTRY_URL         ?? 'localhost:5050'
const WORKSPACE         = process.env.RUNNER_WORKSPACE     ?? '/tmp/vyncicd-runner'
const MAX_STAGE_MS      = Number(process.env.MAX_STAGE_TIMEOUT_MS ?? '300000')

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

async function reportStage(runId, stageName, update) {
  return apiFetch(`/api/runs/${runId}/stage`, { method: 'POST', body: JSON.stringify({ stage: stageName, ...update }) })
}

async function pushLogs(runId, stageName, lines) {
  if (!lines.length) return
  return apiFetch(`/api/runs/${runId}/logs`, { method: 'POST', body: JSON.stringify({ stage: stageName, lines }) })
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
// Never hand runner/server credentials to stage commands (repository code runs there).
const CHILD_ENV_DENYLIST = new Set([
  'RUNNER_SECRET', 'VYNCICD_SECRET', 'VYNCICD_ENCRYPTION_KEY', 'VYNCICD_DATABASE_URL', 'GITEA_TOKEN',
])

function ciEnv(run) {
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
    KUBECONFIG,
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

async function executeStage(run, stage, workDir, settings) {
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
    throw err
  }
  console.log(`[runner] stage=${name} type=${type} starting`)

  let exitCode = 0
  let durationMs = 0
  let skipped = false
  const timeoutMs = Math.max(1000, Number(stage.timeoutMinutes ?? settings.defaultTimeoutMinutes) * 60000)

  try {
    // Secrets are released per stage, only after the server accepted this stage as running (gate passed).
    // A failed fetch fails the stage rather than running it without its secrets.
    const stageSecrets = (await apiFetch(`/api/runner/vault?runId=${encodeURIComponent(runId)}&stage=${encodeURIComponent(name)}`)).variables ?? {}
    const env = { ...ciEnv(run), ...stageSecrets }
    mask = secretMasker(Object.values(stageSecrets))

    if (type === 'run' || type === 'test' || type === 'build') {
      const shellCmd = stage.run ?? `echo "no run command for ${name}"`
      const result = await runCommand('bash', ['-c', shellCmd], { cwd: workDir, env }, onLines, timeoutMs)
      exitCode = result.exitCode
      durationMs = result.durationMs

    } else if (type === 'scan') {
      const result = await executeSecurityScans({
        run, stage, workDir, settings, env, timeoutMs, runCommand, onLines,
        reportScan: scan => apiFetch('/api/security', { method: 'POST', body: JSON.stringify(scan) }),
      })
      exitCode = result.exitCode
      durationMs = result.durationMs
      skipped = result.skipped

    } else if (type === 'deploy') {
      const result = await executeDeployStage({
        run, stage, workDir, env, timeoutMs, runCommand, onLines, resolveTemplate,
        resolveTarget: environment => apiFetch(`/api/runner/deploy-target?environment=${encodeURIComponent(environment)}`),
      })
      exitCode = result.exitCode
      durationMs = result.durationMs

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

  clearInterval(flushTimer)
  await flush()

  const finishedAt = new Date().toISOString()
  const status = skipped ? 'skipped' : (exitCode === 0 ? 'success' : (stage.allowFailure ? 'skipped' : 'failed'))

  await reportStage(runId, name, {
    status,
    finishedAt,
    durationMs,
    exitCode,
  })

  console.log(`[runner] stage=${name} status=${status} exitCode=${exitCode} duration=${durationMs}ms`)
  return { status, exitCode }
}

// ── Clone or update repo ──────────────────────────────────────────────────────

async function prepareWorkdir(run, settings) {
  const safeId = run.id.replace(/[^a-z0-9-]/gi, '')
  const workDir = path.join(WORKSPACE, safeId)

  const { url: repoUrl, redact } = giteaCloneSource(settings, process.env, run.repoFullName)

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

  // Build the exact commit: the webhook SHA, or the SHA pinned on first checkout (so a run
  // resumed after an approval gate never picks up commits pushed while it waited).
  const pinned = run.commitSha || run.checkoutSha
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workDir })
  const head = stdout.trim()
  if (pinned && head !== pinned) {
    try {
      try {
        await execFileAsync('git', ['fetch', '--depth=1', 'origin', pinned], { cwd: workDir, timeout: 60000 })
      } catch (err) {
        const prRef = run.pullRequest?.number
          ? (run.provider === 'gitlab' ? `refs/merge-requests/${run.pullRequest.number}/head` : `refs/pull/${run.pullRequest.number}/head`)
          : null
        if (!prRef) throw err
        await execFileAsync('git', ['fetch', '--depth=1', 'origin', prRef], { cwd: workDir, timeout: 60000 })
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

  console.log(`\n[runner] ▶ claiming run ${run.id} (${run.pipelineName}) branch=${run.branch} commit=${run.commit}`)

  try {
    // Claim the run
    await patchRun(run.id, { status: 'running' })

    const workDir = await prepareWorkdir(run, settings)

    for (const stage of run.stages) {
      if (stage.status === 'success' || stage.status === 'skipped') continue

      const maxAttempts = Math.max(1, Number(stage.retryCount ?? settings.defaultRetryCount) + 1)
      let result
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        result = await executeStage(run, stage, workDir, settings)
        if (result.status !== 'failed' || attempt === maxAttempts) break
        await reportStage(run.id, stage.name, { status: 'pending', retries: attempt })
        console.log(`[runner] retrying stage=${stage.name} attempt=${attempt + 1}/${maxAttempts}`)
      }

      // Gated stage: the server parked the run until someone approves or rejects it
      if (result.status === 'awaiting_approval' || result.status === 'cancelled') {
        rmSync(workDir, { recursive: true, force: true })
        return
      }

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
          error: `Stage "${stage.name}" failed with exit code ${result.exitCode}`,
          finishedAt: new Date().toISOString(),
        })
        // Cleanup
        rmSync(workDir, { recursive: true, force: true })
        return
      }
    }

    await patchRun(run.id, { status: 'success', finishedAt: new Date().toISOString() })
    console.log(`[runner] ✓ run ${run.id} succeeded`)

    // Cleanup workdir
    rmSync(workDir, { recursive: true, force: true })

  } catch (err) {
    console.error(`[runner] ✗ run ${run.id} error: ${err.message}`)
    await patchRun(run.id, {
      status: 'failed',
      error: err.message,
      finishedAt: new Date().toISOString(),
    }).catch(() => {})
  } finally {
    inFlight.delete(run.id)
  }
}

// ── Main poll loop ────────────────────────────────────────────────────────────

async function poll() {
  try {
    const runs = (await apiFetch(`/api/runs?status=pending&executionMode=native&limit=5`))
      .filter(run => (run.executionMode ?? 'native') === 'native')
    const settings = await getRuntimeSettings()
    const capacity = Math.max(0, Number(settings.buildConcurrency) - inFlight.size)
    for (const run of runs.slice(0, capacity)) {
      // Fire and forget — each run processed concurrently
      processRun(run, settings).catch(err => console.error(`[runner] unhandled: ${err.message}`))
    }
  } catch (err) {
    console.error(`[runner] poll error: ${err.message}`)
  }
}

console.log(`[runner] VynCICD Runner Agent starting`)
console.log(`[runner]   BASE_URL:      ${BASE_URL}`)
console.log(`[runner]   POLL_INTERVAL: ${POLL_INTERVAL_MS}ms`)
console.log(`[runner]   KUBECONFIG:    ${KUBECONFIG}`)
console.log(`[runner]   WORKSPACE:     ${WORKSPACE}`)
console.log(`[runner]   REGISTRY_URL:  ${REGISTRY_URL}`)

// Initial poll immediately, then on interval
poll()
setInterval(poll, POLL_INTERVAL_MS)
