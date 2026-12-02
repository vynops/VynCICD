import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { MAX_PACKAGE_BYTES, verifyEnvelope, verifyPackage, compare, sha256, canonical } from './protocol.mjs'
import { readState, saveState, readJSON, atomicJSON, lock, audit } from './store.mjs'

export const confirmationFor = manifest => `INSTALL ${manifest.version} ${manifest.commit.slice(0, 12)}`
const activeStatuses = new Set(['queued', 'running', 'manual-recovery'])

export function baselineOf(config, state) {
  if (!state.baseline) throw new Error('Unknown installed version: a publisher-signed release baseline must be enrolled by an operator')
  return verifyEnvelope(state.baseline, config.publicKey)
}

export function assertIdle(state) {
  if (state.job && activeStatuses.has(state.job.status)) throw new Error('An installation or manual recovery is already pending')
}

export function enrollBaseline(config, bundle, actor = 'operator') {
  const release = lock(config)
  try {
    const state = readState(config)
    assertIdle(state)
    if (state.baseline) throw new Error('Baseline already enrolled; replacing trust requires manual recovery')
    const manifest = verifyPackage(bundle, config.publicKey)
    const result = compare(config.root, manifest, manifest)
    if (result.conflicts.length) throw new Error('Installed files do not match the signed baseline')
    state.baseline = { manifest, signature: bundle.signature }
    audit(state, actor, 'baseline.enroll', 'succeeded', manifest.commit)
    saveState(config, state)
  } finally { release() }
}

async function download(url, limit) {
  for (let redirects = 0; redirects < 5; redirects++) {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password
      || !['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(parsed.hostname)) {
      throw new Error('Untrusted release download location')
    }
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'VynCICD-Updater' },
      redirect: 'manual', signal: AbortSignal.timeout(30000),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      url = new URL(response.headers.get('location'), url).href
      continue
    }
    if (!response.ok) throw new Error(`GitHub release request failed (HTTP ${response.status})`)
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Empty release response')
    let length = 0
    const chunks = []
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (length > limit) throw new Error('Release response exceeds size limit')
        chunks.push(Buffer.from(value))
      }
    } finally { await reader.cancel() }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  throw new Error('Too many release download redirects')
}

export async function latestPackage() {
  const metadata = await download('https://api.github.com/repos/vynops/VynCICD/releases/latest', 1024 * 1024)
  if (metadata.draft || metadata.prerelease || typeof metadata.tag_name !== 'string') throw new Error('Invalid latest published release')
  const bundle = await download(
    `https://github.com/vynops/VynCICD/releases/download/${encodeURIComponent(metadata.tag_name)}/vyncicd-release.json`,
    MAX_PACKAGE_BYTES,
  )
  if (bundle?.manifest?.version !== metadata.tag_name) throw new Error('Release tag and signed version differ')
  return bundle
}

export async function checkRelease(config, actor, verify = false, source = latestPackage) {
  const release = lock(config)
  try {
    const state = readState(config)
    assertIdle(state)
    state.verification = null
    try {
      const baseline = baselineOf(config, state)
      const bundle = await source()
      const manifest = verifyPackage(bundle, config.publicKey)
      const diff = compare(config.root, baseline, manifest)
      if (Date.parse(manifest.publishedAt) < Date.parse(baseline.publishedAt)
        || manifest.version === baseline.version && canonical(manifest) !== canonical(baseline)) {
        diff.blocked.push('Release is older than or reuses the installed version')
      }
      const eligible = !diff.conflicts.length && !diff.blocked.length
        && manifest.commit !== baseline.commit
        && diff.added.length + diff.changed.length + diff.deleted.length > 0
      state.check = {
        status: 'known', checkedAt: new Date().toISOString(), installed: baseline,
        latest: manifest, diff, eligible, error: null,
      }
      if (verify && eligible) {
        const id = crypto.randomUUID()
        const artifact = canonical(bundle)
        atomicJSON(path.join(config.stateDir, `${id}.release.json`), bundle)
        state.verification = {
          id, at: Date.now(), digest: sha256(artifact), baselineDigest: sha256(canonical(baseline)),
          version: manifest.version, commit: manifest.commit, confirmation: confirmationFor(manifest),
        }
      }
      audit(state, actor, verify ? 'release.verify' : 'release.check', eligible ? 'passed' : 'blocked',
        `${manifest.version}: ${diff.conflicts.length} conflicts, ${diff.blocked.length} blockers`)
    } catch (error) {
      state.check = { status: 'failed', checkedAt: new Date().toISOString(), error: error.message }
      audit(state, actor, verify ? 'release.verify' : 'release.check', 'failed', error.message)
    }
    saveState(config, state)
    return publicStatus(config, state)
  } finally { release() }
}

export function approve(config, actor, id, confirmation) {
  const release = lock(config)
  let state
  try {
    state = readState(config)
    assertIdle(state)
    if (!config.enabled) throw new Error('Installation is disabled by operator configuration')
    if (process.platform !== 'linux') throw new Error('Installation requires the validated Linux target platform')
    const verification = state.verification
    if (!verification || verification.id !== id || confirmation !== verification.confirmation
      || Date.now() - verification.at > 15 * 60 * 1000) throw new Error('Fresh verification and exact explicit approval are required')
    const bundle = readJSON(path.join(config.stateDir, `${verification.id}.release.json`))
    const baseline = baselineOf(config, state)
    const manifest = verifyPackage(bundle, config.publicKey)
    const diff = compare(config.root, baseline, manifest)
    if (sha256(canonical(bundle)) !== verification.digest
      || sha256(canonical(baseline)) !== verification.baselineDigest
      || diff.conflicts.length || diff.blocked.length) throw new Error('Verified release or installed files changed; verify again')
    state.job = {
      id: crypto.randomUUID(), status: 'queued', stage: 'approved', approvedAt: Date.now(),
      actor, verification, release: { manifest, signature: bundle.signature }, error: null,
    }
    state.verification = null
    audit(state, actor.id, 'installation.approve', 'queued', `${manifest.version} ${manifest.commit}`)
    saveState(config, state)
    return publicStatus(config, state)
  } catch (error) {
    if (state) {
      audit(state, actor.id, 'installation.approve', 'rejected', error.message)
      saveState(config, state)
    }
    throw error
  } finally { release() }
}

export function publicStatus(config, state = readState(config)) {
  let installed = null, baselineError = null
  try {
    const manifest = baselineOf(config, state)
    installed = { version: manifest.version, commit: manifest.commit, publishedAt: manifest.publishedAt }
  } catch (error) { baselineError = error.message }
  let worker = null
  try { worker = readJSON(path.join(config.stateDir, 'heartbeat.json')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return {
    enabled: config.enabled, installed, baselineError,
    check: state.check, verification: state.verification,
    job: state.job ? {
      id: state.job.id, status: state.job.status, stage: state.job.stage, error: state.job.error,
      version: state.job.release.manifest.version, approvedAt: state.job.approvedAt,
    } : null,
    worker: worker && Date.now() - worker.at < 15000 ? 'online' : 'unknown/offline',
    audit: state.audit.slice(-1000).reverse(),
  }
}
