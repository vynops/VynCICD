import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { fileHash, safeFile, verifyPackage, compare, sha256, canonical } from './protocol.mjs'
import { readJSON, atomicJSON, loadConfig, lock, readState, saveState, audit } from './store.mjs'
import { baselineOf, enrollBaseline } from './service.mjs'

function command(config, executable, args, commit) {
  const result = spawnSync(executable, args, {
    cwd: config.root, encoding: 'utf8', timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, VYNCICD_RELEASE_COMMIT: commit },
  })
  // Command output may contain client secrets; persist only command and exit status.
  if (result.error || result.signal) {
    const error = new Error(`${executable} execution interrupted; operator must verify child processes have stopped`)
    error.unsafe = true
    throw error
  }
  if (result.status !== 0) throw new Error(`${executable} ${args[0]} failed (exit ${result.status})`)
  if (executable === 'pm2' && args[0] === 'jlist') {
    const matches = JSON.parse(result.stdout).filter(app => app.name === 'vyncicd')
    if (matches.length !== 1 || matches[0].pm2_env?.status !== 'online'
      || fs.realpathSync(matches[0].pm2_env.pm_cwd) !== config.root) {
      throw new Error('PM2 must have exactly one online vyncicd process for the configured application root')
    }
  }
}

async function health(config, commit) {
  let lastError = 'Health check did not run'
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch(config.healthUrl, { signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store' })
      if (!response.ok) throw new Error(`Health endpoint returned HTTP ${response.status}`)
      const body = await response.json()
      if (body.status !== 'ok' || body.product !== 'vyncicd' || body.commit !== commit) throw new Error('Health release identity mismatch')
      return
    } catch (error) { lastError = error.message }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`Health check failed: ${lastError}`)
}

function runtimePath(config) {
  const filename = path.join(config.root, '.next')
  if (fs.existsSync(filename) && (!fs.lstatSync(filename).isDirectory() || fs.lstatSync(filename).isSymbolicLink())) {
    throw new Error('Unsafe build directory')
  }
  return filename
}

function actorStillAllowed(config, actor) {
  const users = readJSON(path.join(config.root, 'data', 'users.json'))
  const designated = Array.isArray(users) ? users.filter(user => user && user.superAdmin === true) : []
  if (designated.length !== 1 || !designated.some(user =>
    user.id === actor.id && user.active === true && user.role === 'admin'
    && user.mustChangePassword === false && user.sessionVersion === actor.sessionVersion)) {
    throw new Error('Approving super-admin is no longer authorized')
  }
}

function setStage(config, state, stage) {
  state.job.stage = stage
  audit(state, 'worker', `installation.${stage}`, 'running', state.job.id)
  saveState(config, state)
}

export async function installQueued(config, execute = command, checkHealth = health) {
  const release = lock(config)
  let state, job
  let stopped = false, runtimeMoved = false, mutationStarted = false, directory
  const touched = []
  try {
    state = readState(config)
    job = state.job
    if (!job || job.status !== 'queued') return
    if (!config.enabled) throw new Error('Installation disabled before worker execution')
    if (Date.now() - job.approvedAt > 15 * 60 * 1000) throw new Error('Installation approval expired')
    actorStillAllowed(config, job.actor)
    const baseline = baselineOf(config, state)
    const bundle = readJSON(path.join(config.stateDir, `${job.verification.id}.release.json`))
    const next = verifyPackage(bundle, config.publicKey)
    if (sha256(canonical(bundle)) !== job.verification.digest
      || sha256(canonical(baseline)) !== job.verification.baselineDigest
      || canonical(next) !== canonical(job.release.manifest)) throw new Error('Approved release or baseline changed')
    const diff = compare(config.root, baseline, next)
    if (diff.conflicts.length || diff.blocked.length) throw new Error('Revalidation blocked by local conflicts or release policy')
    const affected = [...diff.added, ...diff.changed, ...diff.deleted]
    directory = path.join(config.stateDir, job.id)
    fs.mkdirSync(directory, { mode: 0o700 })
    job.status = 'running'
    job.previousBaseline = state.baseline
    job.affected = affected
    job.touched = []
    setStage(config, state, 'backup')
    fs.mkdirSync(path.join(directory, 'files'), { mode: 0o700 })
    for (const name of affected) {
      if (!baseline.files[name]) continue
      const source = safeFile(config.root, name)
      const destination = path.join(directory, 'files', ...name.split('/'))
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL)
      fs.chmodSync(destination, fs.statSync(source).mode & 0o777)
      const fd = fs.openSync(destination, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      if (sha256(fs.readFileSync(destination)) !== baseline.files[name].sha256) throw new Error('Backup hash verification failed')
    }
    const runtime = runtimePath(config)
    if (!fs.existsSync(path.join(runtime, 'BUILD_ID'))) throw new Error('A previous production build is required for safe rollback')
    const refreshed = compare(config.root, baseline, next)
    if (refreshed.conflicts.length || refreshed.blocked.length) throw new Error('Installed files changed during backup')
    actorStillAllowed(config, job.actor)
    execute(config, 'pm2', ['jlist'], baseline.commit)
    setStage(config, state, 'stopping')
    execute(config, 'pm2', ['stop', 'vyncicd'], baseline.commit)
    stopped = true
    const finalCheck = compare(config.root, baseline, next)
    if (finalCheck.conflicts.length || finalCheck.blocked.length) throw new Error('Installed files changed before application')
    fs.renameSync(runtime, path.join(directory, 'previous-build'))
    runtimeMoved = true
    setStage(config, state, 'applying')
    for (const name of affected) {
      const filename = safeFile(config.root, name)
      if (fileHash(config.root, name) !== (baseline.files[name]?.sha256 ?? null)) throw new Error('Concurrent file modification detected')
      // Journal intent before mutation: an interrupted operation is never silently resumed.
      touched.push(name)
      job.touched = [...touched]
      saveState(config, state)
      mutationStarted = true
      if (!next.files[name]) fs.unlinkSync(filename)
      else {
        fs.mkdirSync(path.dirname(filename), { recursive: true })
        const data = Buffer.from(bundle.files[name], 'base64')
        const temporary = `${filename}.updater-${job.id}`
        const fd = fs.openSync(temporary, 'wx', baseline.files[name] ? fs.statSync(filename).mode & 0o777 : 0o644)
        try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        fs.renameSync(temporary, filename)
      }
    }
    setStage(config, state, 'building')
    execute(config, 'npm', ['run', 'build'], next.commit)
    const afterBuild = compare(config.root, next, next)
    if (afterBuild.conflicts.length) throw new Error('Build modified release source files')
    setStage(config, state, 'restarting')
    execute(config, 'pm2', ['restart', 'vyncicd', '--update-env'], next.commit)
    setStage(config, state, 'health-check')
    await checkHealth(config, next.commit)
    execute(config, 'pm2', ['jlist'], next.commit)
    execute(config, 'pm2', ['save'], next.commit)
    state.baseline = job.release
    state.check = null
    job.status = 'succeeded'
    job.stage = 'complete'
    audit(state, 'worker', 'installation.complete', 'succeeded', next.commit)
    saveState(config, state)
  } catch (error) {
    if (!job) throw error
    job.error = error.message
    audit(state, 'worker', 'installation.failed', 'failed', error.message)
    if (error.unsafe || job.stage === 'stopping' && !stopped) {
      job.status = 'manual-recovery'
    } else if (stopped) {
      try {
        setStage(config, state, 'rolling-back')
        execute(config, 'pm2', ['stop', 'vyncicd'], job.previousBaseline.manifest.commit)
        for (const name of touched) {
          const current = fileHash(config.root, name)
          if (current !== (job.release.manifest.files[name]?.sha256 ?? null)
            && current !== (job.previousBaseline.manifest.files[name]?.sha256 ?? null)) {
            throw new Error('Concurrent changes prevent safe file rollback')
          }
        }
        for (const name of [...touched].reverse()) {
          const destination = safeFile(config.root, name)
          const original = job.previousBaseline.manifest.files[name]
          if (original) {
            const backup = path.join(directory, 'files', ...name.split('/'))
            if (sha256(fs.readFileSync(backup)) !== original.sha256) throw new Error('Backup changed; rollback is unsafe')
            fs.copyFileSync(backup, destination)
          } else if (fs.existsSync(destination)) fs.unlinkSync(destination)
        }
        if (runtimeMoved) {
          const runtime = runtimePath(config)
          if (fs.existsSync(runtime)) fs.renameSync(runtime, path.join(directory, 'failed-build'))
          fs.renameSync(path.join(directory, 'previous-build'), runtime)
        }
        const baseline = job.previousBaseline.manifest
        if (mutationStarted && compare(config.root, baseline, baseline).conflicts.length) throw new Error('Rollback source verification failed')
        execute(config, 'pm2', ['restart', 'vyncicd', '--update-env'], baseline.commit)
        await checkHealth(config, baseline.commit)
        execute(config, 'pm2', ['jlist'], baseline.commit)
        execute(config, 'pm2', ['save'], baseline.commit)
        state.baseline = job.previousBaseline
        job.status = 'rolled-back'
        audit(state, 'worker', 'installation.rollback', 'succeeded', baseline.commit)
      } catch (recoveryError) {
        job.status = 'manual-recovery'
        job.error += `; rollback failed: ${recoveryError.message}`
      }
    } else job.status = 'failed'
    saveState(config, state)
  } finally { release() }
}

export async function runWorker(config, once = false) {
  if (process.platform !== 'linux') throw new Error('The installation worker supports Linux only')
  const release = lock(config, 'worker.lock')
  try {
    do {
      atomicJSON(path.join(config.stateDir, 'heartbeat.json'), { at: Date.now(), pid: process.pid })
      const state = readState(config)
      if (state.job?.status === 'running') throw new Error('Interrupted installation requires manual recovery; do not resume automatically')
      if (state.job?.status === 'queued') await installQueued(loadConfig(config.configFile))
      if (!once) await new Promise(resolve => setTimeout(resolve, 3000))
    } while (!once)
  } finally { release() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const config = loadConfig()
    if (process.argv[2] === 'enroll-baseline') enrollBaseline(config, readJSON(process.argv[3]))
    else if (process.argv[2] === 'run') await runWorker(config, process.argv.includes('--once'))
    else throw new Error('Usage: worker.mjs enroll-baseline RELEASE.json | run [--once]')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
