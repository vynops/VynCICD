/**
 * Supply-chain steps of the runner:
 *  - after a successful build stage: SBOM (syft), signature (cosign sign) and SLSA provenance attestation
 *    (cosign attest) for every built image digest, recorded on the server per digest;
 *  - before a deploy stage applies anything: `cosign verify` / `cosign verify-attestation` of every image
 *    digest it will deploy when the environment requires it (fail closed).
 *
 * Built images: one reference per line in $VYNCICD_IMAGE_REFS_FILE (written by the build command), else the
 * stage's `images:` list, else ${IMAGE}. Tags are resolved to digests with `docker image inspect` (RepoDigests,
 * available after `docker push`) or `crane digest`.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export const SIGNING_SECRETS = ['COSIGN_KEY', 'COSIGN_PASSWORD']
export const IMAGE_REFS_FILE = '.vyncicd-image-refs'
export const PROVENANCE_TYPE = 'slsaprovenance1'
const DIGEST_RE = /@(sha256:[a-f0-9]{64})$/i
const TOOL_TIMEOUT_MS = 10 * 60 * 1000

const INSTALL_HINT = {
  syft: 'install syft on the runner (https://github.com/anchore/syft#installation)',
  cosign: 'install cosign on the runner (https://docs.sigstore.dev/cosign/system_config/installation/)',
}

export class SupplyChainError extends Error {}

/** Default executor: execFile without a shell; resolves {stdout, stderr}, rejects with err.code / err.stderr. */
export function defaultExec(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: TOOL_TIMEOUT_MS, ...opts })
}

/** Stage env without the signing secrets (the build command and pods never see them). */
export function withoutSigningSecrets(variables = {}) {
  return Object.fromEntries(Object.entries(variables).filter(([k]) => !SIGNING_SECRETS.includes(k)))
}

export function cosignOptions(env = process.env) {
  return {
    tlog: env.RUNNER_COSIGN_TLOG === 'true',
    allowInsecureRegistry: env.RUNNER_COSIGN_ALLOW_INSECURE_REGISTRY === 'true',
  }
}

export function digestOf(ref) {
  return String(ref ?? '').match(DIGEST_RE)?.[1]?.toLowerCase()
}

export function imageRepository(ref) {
  const r = String(ref ?? '').split('@')[0]
  const slash = r.lastIndexOf('/')
  const colon = r.lastIndexOf(':')
  return colon > slash ? r.slice(0, colon) : r
}

function shortDigest(ref) {
  return (digestOf(ref) ?? '').replace('sha256:', '').slice(0, 12)
}

// ── Command construction (exported for tests) ────────────────────────────────

export function sbomArgs(ref, format, outFile) {
  return [ref, '-o', `${format}=${outFile}`]
}

export function signArgs(ref, opts = {}) {
  return ['sign', '--yes', '--key', 'env://COSIGN_KEY',
    ...(opts.tlog ? [] : ['--tlog-upload=false']),
    ...(opts.allowInsecureRegistry ? ['--allow-insecure-registry'] : []),
    ref]
}

export function attestArgs(ref, predicateFile, opts = {}) {
  return ['attest', '--yes', '--key', 'env://COSIGN_KEY', '--type', PROVENANCE_TYPE, '--predicate', predicateFile,
    ...(opts.tlog ? [] : ['--tlog-upload=false']),
    ...(opts.allowInsecureRegistry ? ['--allow-insecure-registry'] : []),
    ref]
}

export function verifyArgs(ref, keyFile, opts = {}) {
  return ['verify', '--key', keyFile,
    ...(opts.tlog ? [] : ['--insecure-ignore-tlog=true']),
    ...(opts.allowInsecureRegistry ? ['--allow-insecure-registry'] : []),
    ref]
}

export function verifyAttestationArgs(ref, keyFile, opts = {}) {
  return ['verify-attestation', '--key', keyFile, '--type', PROVENANCE_TYPE,
    ...(opts.tlog ? [] : ['--insecure-ignore-tlog=true']),
    ...(opts.allowInsecureRegistry ? ['--allow-insecure-registry'] : []),
    ref]
}

/** What a build stage will do; fork (untrusted) runs never sign or attest. */
export function supplyChainPlan(run, stage) {
  const untrusted = run?.untrusted === true
  const format = stage?.sbom ? (stage.sbom === 'cyclonedx' ? 'cyclonedx-json' : 'spdx-json') : null
  return {
    sbom: format,
    sign: stage?.sign === true && !untrusted,
    provenance: stage?.provenance === true && !untrusted,
    skippedForUntrusted: untrusted && (stage?.sign === true || stage?.provenance === true),
  }
}

export function wantsSupplyChain(stage) {
  return stage?.type === 'build' && !!(stage.sbom || stage.sign || stage.provenance)
}

/** Fail with a clear message when a required tool is missing on the runner. */
export async function requireTool(tool, exec = defaultExec) {
  try {
    await exec(tool, ['version'], { timeout: 30000 })
  } catch (err) {
    if (err?.code === 'ENOENT') throw new SupplyChainError(`${tool} is required by this stage but was not found on the runner: ${INSTALL_HINT[tool] ?? `install ${tool}`}`)
    throw new SupplyChainError(`${tool} is not usable on the runner: ${String(err?.message ?? err).split('\n')[0]}`)
  }
}

/** Image references the build produced (see module comment). */
export function builtImageRefs({ stage, env, workDir, resolveTemplate = (s) => s }) {
  const file = path.join(workDir, IMAGE_REFS_FILE)
  if (existsSync(file)) {
    const refs = readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    if (refs.length) return Array.from(new Set(refs)).slice(0, 20)
  }
  const list = stage.images?.length ? stage.images : ['${IMAGE}']
  return Array.from(new Set(list.map(i => resolveTemplate(String(i), env).trim()).filter(Boolean)))
}

/** `repo:tag` → `repo@sha256:…` using the local docker image's RepoDigests, else `crane digest`. */
export async function resolveDigest(ref, exec = defaultExec, env = process.env) {
  if (digestOf(ref)) return `${imageRepository(ref)}@${digestOf(ref)}`
  if (/\$\{/.test(ref)) throw new SupplyChainError(`image reference "${ref}" has unresolved variables`)
  const repo = imageRepository(ref)
  try {
    const { stdout } = await exec('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', ref], { env, timeout: 60000 })
    const digests = JSON.parse(String(stdout).trim() || '[]')
    const match = (Array.isArray(digests) ? digests : []).find(d => imageRepository(d) === repo && digestOf(d))
    if (match) return `${repo}@${digestOf(match)}`
  } catch { /* fall through to crane */ }
  try {
    const { stdout } = await exec('crane', ['digest', ref], { env, timeout: 60000 })
    const digest = String(stdout).trim()
    if (/^sha256:[a-f0-9]{64}$/.test(digest)) return `${repo}@${digest}`
  } catch { /* reported below */ }
  throw new SupplyChainError(`could not resolve the digest of ${ref}: push it to the registry in the build command (docker push), write "repo@sha256:…" lines to $VYNCICD_IMAGE_REFS_FILE, or install crane`)
}

function toolError(tool, err) {
  const detail = String(err?.stderr || err?.message || err).split('\n').map(l => l.trim()).filter(Boolean).slice(-3).join(' | ')
  return new SupplyChainError(`${tool} failed: ${detail.slice(0, 500)}`)
}

/**
 * SBOM / sign / attest for the images of a successful build stage, then report the per-digest records.
 * Throws SupplyChainError (the stage fails) on any problem — nothing is skipped silently.
 */
export async function runSupplyChain({
  run, stage, env, workDir, tmpDir, onLines, apiFetch, rawApi, uploadFile, runnerId, resolveTemplate, exec = defaultExec,
}) {
  const plan = supplyChainPlan(run, stage)
  if (plan.skippedForUntrusted) onLines(['[supply-chain] fork pull request run: image signing and provenance attestation are disabled'])
  if (!plan.sbom && !plan.sign && !plan.provenance) return []
  if (plan.sbom) await requireTool('syft', exec)
  if (plan.sign || plan.provenance) {
    await requireTool('cosign', exec)
    if (!env.COSIGN_KEY) throw new SupplyChainError('signing needs the vault variable COSIGN_KEY (cosign private key) for this pipeline or environment')
  }
  const opts = cosignOptions(env)
  const dir = path.join(tmpDir, `supply-chain-${stage.name}`)
  mkdirSync(dir, { recursive: true })
  const toolEnv = { ...env, ...(env.COSIGN_PASSWORD === undefined ? { COSIGN_PASSWORD: '' } : {}) }
  const stageQuery = `runId=${encodeURIComponent(run.id)}&stage=${encodeURIComponent(stage.name)}`
  try {
    const refs = builtImageRefs({ stage, env, workDir, resolveTemplate })
    if (!refs.length) throw new SupplyChainError('no built images found (set images: on the stage or write $VYNCICD_IMAGE_REFS_FILE)')
    let keyId
    if (plan.sign || plan.provenance) {
      try {
        const { stdout } = await exec('cosign', ['public-key', '--key', 'env://COSIGN_KEY'], { env: toolEnv })
        keyId = `sha256:${createHash('sha256').update(String(stdout).trim()).digest('hex').slice(0, 16)}`
      } catch (err) { throw toolError('cosign public-key', err) }
    }
    let predicateFile
    if (plan.provenance) {
      const { predicate } = await apiFetch(`/api/runner/supply-chain/provenance?${stageQuery}&runner=${encodeURIComponent(runnerId ?? '')}`)
      predicateFile = path.join(dir, 'provenance.json')
      writeFileSync(predicateFile, JSON.stringify(predicate, null, 2))
    }

    const reports = []
    for (const raw of refs) {
      const ref = await resolveDigest(raw, exec, env)
      const short = shortDigest(ref)
      const report = { image: ref }
      onLines([`[supply-chain] ${ref}`])
      if (plan.sbom) {
        const ext = plan.sbom === 'cyclonedx-json' ? 'cdx.json' : 'spdx.json'
        const file = path.join(dir, `sbom-${short}.${ext}`)
        try { await exec('syft', sbomArgs(ref, plan.sbom, file), { env }) } catch (err) { throw toolError('syft', err) }
        const name = `sbom-${short}.${ext}`
        const uploaded = await uploadFile(rawApi, { runId: run.id, stage: stage.name, name, kind: 'artifact', expireDays: 90, file })
        report.sbom = { artifactId: uploaded?.artifact?.id ?? name, name, format: plan.sbom }
        onLines([`[supply-chain]   SBOM (${plan.sbom}) stored as artifact ${name}`])
      }
      if (plan.sign) {
        try { await exec('cosign', signArgs(ref, opts), { env: toolEnv }) } catch (err) { throw toolError('cosign sign', err) }
        report.signed = true
        report.keyId = keyId
        onLines([`[supply-chain]   signed (key ${keyId})`])
      }
      if (plan.provenance) {
        try { await exec('cosign', attestArgs(ref, predicateFile, opts), { env: toolEnv }) } catch (err) { throw toolError('cosign attest', err) }
        const name = `provenance-${short}.json`
        const uploaded = await uploadFile(rawApi, { runId: run.id, stage: stage.name, name, kind: 'artifact', expireDays: 90, file: predicateFile })
        report.provenance = true
        report.provenanceArtifactId = uploaded?.artifact?.id ?? name
        onLines([`[supply-chain]   SLSA provenance attested (${PROVENANCE_TYPE})`])
      }
      reports.push(report)
    }
    await apiFetch(`/api/runner/supply-chain?${stageQuery}`, { method: 'POST', body: JSON.stringify({ images: reports }) })
    return reports
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Extra pin references so a manifest that pulls the same repository through another registry host
 * (e.g. ${K8S_IMAGE} = cicd-registry:5000/o/r vs. the pushed localhost:5050/o/r) is pinned to the verified digest.
 */
export function pinRefs(verified, env = {}) {
  const out = new Set(verified)
  const aliases = [env.K8S_IMAGE, env.IMAGE].filter(Boolean).map(imageRepository)
  for (const ref of verified) {
    const repoPath = imageRepository(ref).split('/').slice(1).join('/')
    for (const alias of aliases) {
      if (repoPath && alias.split('/').slice(1).join('/') === repoPath) out.add(`${alias}@${digestOf(ref)}`)
    }
  }
  return [...out]
}

/**
 * Verify every image digest a deploy stage will apply. Returns { ok, images, required } or throws
 * SupplyChainError when verification is required and fails (fail closed).
 */
export async function verifyBeforeDeploy({ run, stage, target, secrets = {}, onLines, apiFetch, tmpDir, exec = defaultExec, env = process.env }) {
  const policy = target?.supplyChain ?? {}
  const required = { signature: policy.requireSignedImages === true, provenance: policy.requireProvenance === true }
  if (!required.signature && !required.provenance) return { ok: true, images: [], required: false }
  const what = [required.signature && 'signatures', required.provenance && 'provenance'].filter(Boolean).join(' and ')
  onLines([`[verify] environment "${target.environment}" requires ${what}`])
  const publicKey = String(policy.publicKey || secrets.COSIGN_PUBLIC_KEY || '').trim()
  if (!publicKey) throw new SupplyChainError(`environment "${target.environment}" requires verified images but no cosign public key is configured (environment setting or vault variable COSIGN_PUBLIC_KEY)`)
  const { images = [] } = await apiFetch(`/api/runner/supply-chain?runId=${encodeURIComponent(run.id)}&stage=${encodeURIComponent(stage.name)}`)
  if (!images.length) throw new SupplyChainError('no image digests are known for this deploy: build them in this run with sign/provenance enabled, or promote a recorded deployment')
  await requireTool('cosign', exec)
  const opts = cosignOptions(env)
  const dir = path.join(tmpDir, `verify-${stage.name}`)
  mkdirSync(dir, { recursive: true })
  const keyFile = path.join(dir, 'cosign.pub')
  writeFileSync(keyFile, `${publicKey}\n`, { mode: 0o600 })
  try {
    for (const ref of images) {
      if (!digestOf(ref)) throw new SupplyChainError(`${ref} is not pinned by digest`)
      if (required.signature) {
        try { await exec('cosign', verifyArgs(ref, keyFile, opts), { env }) } catch (err) { throw toolError(`cosign verify ${ref}`, err) }
        onLines([`[verify] signature ok: ${ref}`])
      }
      if (required.provenance) {
        try { await exec('cosign', verifyAttestationArgs(ref, keyFile, opts), { env }) } catch (err) { throw toolError(`cosign verify-attestation ${ref}`, err) }
        onLines([`[verify] provenance ok: ${ref}`])
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return { ok: true, images, required: true }
}
