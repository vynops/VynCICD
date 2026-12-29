import type { Environment, Pipeline, PipelineRun, SecurityScan, StageRun, SupplyChainStageFields, VulnSeverity } from '@/lib/data-store'

// Supply-chain security: build-stage options (SBOM, signing, provenance), the per-digest record the runner
// reports, the SLSA v1 provenance predicate VynCICD generates, and environment verify-before-deploy settings.
// Pure (no I/O) so routes, the runner contract and tests share one implementation.

export const SUPPLY_CHAIN_KEYS = ['sbom', 'sign', 'provenance', 'images'] as const
/** Vault variables only released to stages that sign or attest, and never passed to the build command. */
export const SIGNING_SECRET_NAMES = ['COSIGN_KEY', 'COSIGN_PASSWORD'] as const
export const SLSA_PREDICATE_TYPE = 'https://slsa.dev/provenance/v1'
export const BUILD_TYPE = 'https://vyncicd.dev/buildtypes/pipeline-run/v1'
export const MAX_STAGE_IMAGES = 20
const IMAGE_REF_RE = /^[A-Za-z0-9${}][A-Za-z0-9._\-/:@${}]{0,299}$/
export const DIGEST_REF_RE = /^[a-z0-9]+(?:[._\-/:][A-Za-z0-9]+)*@sha256:[a-f0-9]{64}$/i
const PEM_PUBLIC_KEY_RE = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/

export type SbomFormat = 'spdx-json' | 'cyclonedx-json'

export interface SupplyChainRecord {
  id: string
  image: string             // repo@sha256:...
  repository: string
  digest: string            // sha256:...
  runId: string
  stage: string
  pipelineId: string
  pipelineName: string
  repoFullName: string
  commit: string
  branch: string
  sbom?: { artifactId: string; name: string; format: SbomFormat }
  signed: boolean
  keyId?: string
  provenance: boolean
  provenanceArtifactId?: string
  createdAt: string
}

export interface VulnerabilitySummary {
  scans: number
  critical: number
  high: number
  medium: number
  low: number
  highest: VulnSeverity | 'none'
}

export function wantsSupplyChain(stage: SupplyChainStageFields): boolean {
  return !!(stage.sbom || stage.sign || stage.provenance)
}

export function sbomFormat(value: SupplyChainStageFields['sbom']): SbomFormat | null {
  if (!value) return null
  return value === 'cyclonedx' ? 'cyclonedx-json' : 'spdx-json'
}

/** Validation problems for a stage's supply-chain options (YAML and UI/API share it). */
export function supplyChainStageProblems(stage: SupplyChainStageFields & { name?: string; type?: string }): string[] {
  const label = `Stage "${stage.name ?? '?'}"`
  const problems: string[] = []
  const present = SUPPLY_CHAIN_KEYS.filter(k => stage[k] !== undefined)
  if (!present.length) return problems
  if (stage.type !== 'build') return [`${label}: ${present.join(', ')} ${present.length > 1 ? 'are' : 'is'} only valid on build stages.`]
  if (stage.sbom !== undefined && ![true, false, 'spdx', 'cyclonedx'].includes(stage.sbom as never)) {
    problems.push(`${label}: sbom must be true, false, "spdx" or "cyclonedx".`)
  }
  for (const key of ['sign', 'provenance'] as const) {
    if (stage[key] !== undefined && typeof stage[key] !== 'boolean') problems.push(`${label}: ${key} must be true or false.`)
  }
  if (stage.images !== undefined) {
    const images = stage.images
    if (!Array.isArray(images) || !images.length || images.length > MAX_STAGE_IMAGES
      || images.some(i => typeof i !== 'string' || !IMAGE_REF_RE.test(i.trim()))) {
      problems.push(`${label}: images must be a list of 1-${MAX_STAGE_IMAGES} image references (e.g. \${IMAGE} or registry/app:tag).`)
    }
  }
  return problems
}

/** Normalised supply-chain fields of a stage (drops false/empty values). */
export function pickSupplyChainFields(stage: SupplyChainStageFields): SupplyChainStageFields {
  return {
    ...(stage.sbom ? { sbom: stage.sbom === 'cyclonedx' || stage.sbom === 'spdx' ? stage.sbom : true } : {}),
    ...(stage.sign === true ? { sign: true } : {}),
    ...(stage.provenance === true ? { provenance: true } : {}),
    ...(Array.isArray(stage.images) && stage.images.length ? { images: stage.images.map(i => i.trim()) } : {}),
  }
}

/** `reg:5000/o/r:tag@sha256:..` → `reg:5000/o/r`. */
export function imageRepository(ref: string): string {
  const r = String(ref ?? '').split('@')[0]
  const slash = r.lastIndexOf('/')
  const colon = r.lastIndexOf(':')
  return colon > slash ? r.slice(0, colon) : r
}

export function imageDigest(ref: string): string | undefined {
  return String(ref ?? '').match(/@(sha256:[a-f0-9]{64})$/i)?.[1]?.toLowerCase()
}

/** Registry host of an image reference; Docker Hub images (no host) are `docker.io`. */
export function imageRegistry(ref: string): string {
  const repo = imageRepository(ref)
  const first = repo.split('/')[0]
  return repo.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost') ? first : 'docker.io'
}

function strip(text: unknown, max = 300): string {
  return typeof text === 'string' ? text.replace(/[\0\r\n]/g, ' ').slice(0, max) : ''
}

/** Clone URL without embedded credentials, or a provider/repo URI when none is recorded. */
function sourceUri(run: PipelineRun): string {
  if (run.cloneUrl) {
    try {
      const u = new URL(run.cloneUrl)
      u.username = ''
      u.password = ''
      return `git+${u.toString()}`
    } catch { /* not a URL */ }
  }
  return `git+${run.provider ?? 'git'}:${run.repoFullName}`
}

export interface ProvenanceInput {
  run: PipelineRun
  stage: StageRun
  pipeline?: Pick<Pipeline, 'id' | 'name' | 'definitionSource' | 'definitionPath'>
  publicUrl: string
  runnerId?: string
  finishedOn?: string
}

/** SLSA v1 provenance predicate for images built by a run stage; `cosign attest` adds the image digest as subject. */
export function buildProvenance({ run, stage, pipeline, publicUrl, runnerId, finishedOn = new Date().toISOString() }: ProvenanceInput) {
  const base = publicUrl.replace(/\/+$/, '')
  const builderId = base || 'urn:vyncicd:builder'
  const commit = run.commitSha ?? run.checkoutSha ?? run.commit
  return {
    buildDefinition: {
      buildType: BUILD_TYPE,
      externalParameters: {
        repository: run.repoFullName,
        ref: run.branch,
        commit,
        pipeline: { id: run.pipelineId, name: run.pipelineName },
        stage: stage.name,
        trigger: run.trigger,
        ...(pipeline?.definitionSource === 'repo' ? { definitionPath: run.definitionPath ?? pipeline.definitionPath ?? '.vyncicd.yml' } : {}),
        ...(run.pullRequest ? { pullRequest: run.pullRequest.number } : {}),
      },
      internalParameters: {
        runId: run.id,
        ...(runnerId ? { runner: strip(runnerId, 100) } : {}),
        ...(run.claimedBy ? { claimedBy: run.claimedBy } : {}),
      },
      resolvedDependencies: [{
        uri: `${sourceUri(run)}@refs/heads/${run.branch}`,
        digest: /^[0-9a-f]{40,64}$/.test(commit) ? { gitCommit: commit } : { gitCommitShort: strip(commit, 64) },
      }],
    },
    runDetails: {
      builder: { id: builderId },
      metadata: {
        invocationId: base ? `${base}/runs/${encodeURIComponent(run.id)}` : `urn:vyncicd:run:${run.id}`,
        startedOn: stage.startedAt ?? run.startedAt,
        finishedOn,
      },
    },
  }
}

const SEVERITY_ORDER: (VulnSeverity | 'none')[] = ['none', 'informational', 'low', 'medium', 'high', 'critical']
export function severityRank(s: VulnSeverity | 'none'): number { return SEVERITY_ORDER.indexOf(s) }

export function vulnerabilitySummary(scans: SecurityScan[]): VulnerabilitySummary {
  const summary: VulnerabilitySummary = { scans: scans.length, critical: 0, high: 0, medium: 0, low: 0, highest: 'none' }
  for (const scan of scans) {
    for (const v of scan.vulnerabilities ?? []) {
      if (v.severity === 'critical' || v.severity === 'high' || v.severity === 'medium' || v.severity === 'low') summary[v.severity]++
      if (severityRank(v.severity) > severityRank(summary.highest)) summary.highest = v.severity
    }
    for (const f of scan.secretFindings ?? []) {
      if (severityRank(f.severity) > severityRank(summary.highest)) summary.highest = f.severity
    }
  }
  return summary
}

/** Scans relevant to a run: its own, its promotion source's, and other runs of the same repository commit. */
export function scansForRun(run: PipelineRun, scans: SecurityScan[], runs: PipelineRun[], sourceRunId?: string): SecurityScan[] {
  const commit = run.commitSha ?? run.checkoutSha ?? run.commit
  const sameCommit = new Set(runs
    .filter(r => r.repoFullName === run.repoFullName && [r.commitSha, r.checkoutSha, r.commit].some(c => c && c === commit))
    .map(r => r.id))
  return scans.filter(s => s.runId === run.id || s.runId === sourceRunId || sameCommit.has(s.runId))
}

export type EnvironmentSupplyChain = Pick<Environment, 'requireSignedImages' | 'requireProvenance' | 'cosignPublicKey'>

/** Parse verify-before-deploy settings from an environment request; only keys present in the body are returned. */
export function parseEnvironmentSupplyChain(body: unknown): { value: { [K in keyof EnvironmentSupplyChain]?: EnvironmentSupplyChain[K] | null } } | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const value: { [K in keyof EnvironmentSupplyChain]?: EnvironmentSupplyChain[K] | null } = {}
  for (const key of ['requireSignedImages', 'requireProvenance'] as const) {
    if (b[key] === undefined) continue
    if (typeof b[key] !== 'boolean') return { error: `${key} must be true or false.` }
    value[key] = b[key] ? true : null
  }
  if (b.cosignPublicKey !== undefined) {
    const key = typeof b.cosignPublicKey === 'string' ? b.cosignPublicKey.trim() : null
    if (key === null) return { error: 'cosignPublicKey must be a PEM public key.' }
    if (key && (key.length > 8192 || !PEM_PUBLIC_KEY_RE.test(key))) {
      return { error: 'cosignPublicKey must be a PEM public key (-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----).' }
    }
    value.cosignPublicKey = key || null
  }
  return { value }
}

/** Apply parsed settings to an environment (null removes the field). */
export function applyEnvironmentSupplyChain(env: Environment, value: { [K in keyof EnvironmentSupplyChain]?: EnvironmentSupplyChain[K] | null }): Environment {
  const next = { ...env } as Environment & Record<string, unknown>
  for (const [k, v] of Object.entries(value)) {
    if (v === null) delete next[k]
    else if (v !== undefined) next[k] = v
  }
  return next
}

/** Image digest references (`image: repo@sha256:...`) written literally in a manifest. */
export function manifestDigestRefs(manifest: string | undefined): string[] {
  const refs = new Set<string>()
  for (const m of String(manifest ?? '').matchAll(/^\s*-?\s*image:\s*["']?([^\s"'#]+)["']?/gm)) {
    if (DIGEST_REF_RE.test(m[1])) refs.add(m[1])
  }
  return [...refs]
}

/** Literal (non-templated) image references in a manifest. */
export function manifestImageRefs(manifest: string | undefined): string[] {
  const refs = new Set<string>()
  for (const m of String(manifest ?? '').matchAll(/^\s*-?\s*image:\s*["']?([^\s"'#]+)["']?/gm)) {
    if (!m[1].includes('${') && !m[1].includes('{{')) refs.add(m[1])
  }
  return [...refs]
}

/**
 * The image digests a deploy stage will apply, as far as the server knows them: the pinned digests of a
 * promotion/rollback, otherwise the digests built (and recorded) earlier in the same run, plus digests
 * written literally in an inline manifest.
 */
export function deployImageDigests(run: PipelineRun, stage: StageRun, records: SupplyChainRecord[]): string[] {
  const out = new Set<string>()
  if (run.promotion) {
    for (const ref of run.promotion.imageDigests ?? []) if (imageDigest(ref)) out.add(ref)
  } else {
    for (const r of records) if (r.runId === run.id) out.add(r.image)
  }
  if ((stage.deployTool ?? 'kubectl') === 'kubectl') for (const ref of manifestDigestRefs(stage.manifest)) out.add(ref)
  return [...out]
}

/** Records describing a digest, newest first (a digest may be rebuilt or re-signed by several runs). */
export function recordsForDigest(records: SupplyChainRecord[], ref: string): SupplyChainRecord[] {
  const digest = imageDigest(ref)
  if (!digest) return []
  const repo = imageRepository(ref).toLowerCase()
  return records.filter(r => r.digest === digest && r.repository.toLowerCase() === repo)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** Combined supply-chain facts about a digest across its records. */
export function digestFacts(records: SupplyChainRecord[], ref: string) {
  const list = recordsForDigest(records, ref)
  return {
    image: ref,
    recorded: list.length > 0,
    signed: list.some(r => r.signed),
    provenance: list.some(r => r.provenance),
    sbom: list.some(r => !!r.sbom),
    keyIds: Array.from(new Set(list.map(r => r.keyId).filter((k): k is string => !!k))),
    runIds: Array.from(new Set(list.map(r => r.runId))),
  }
}

export interface RecordReport {
  image: string
  sbom?: { artifactId: string; name: string; format: SbomFormat }
  signed?: boolean
  keyId?: string
  provenance?: boolean
  provenanceArtifactId?: string
}

/** Validate a runner record report; untrusted runs can never claim signatures or provenance. */
export function validateRecordReports(body: unknown, untrusted: boolean): { value: RecordReport[] } | { error: string } {
  const images = (body as { images?: unknown })?.images
  if (!Array.isArray(images) || !images.length || images.length > MAX_STAGE_IMAGES) return { error: 'images must be a non-empty list.' }
  const out: RecordReport[] = []
  for (const raw of images as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || typeof raw.image !== 'string' || !DIGEST_REF_RE.test(raw.image)) {
      return { error: 'Each image must be a repo@sha256:<digest> reference.' }
    }
    const sbom = raw.sbom as Record<string, unknown> | undefined
    if (sbom !== undefined && (typeof sbom !== 'object' || typeof sbom.artifactId !== 'string' || typeof sbom.name !== 'string'
      || (sbom.format !== 'spdx-json' && sbom.format !== 'cyclonedx-json'))) return { error: 'Invalid sbom reference.' }
    if ((raw.signed === true || raw.provenance === true) && untrusted) return { error: 'Fork pull request runs cannot sign or attest images.' }
    out.push({
      image: raw.image,
      ...(sbom ? { sbom: { artifactId: strip(sbom.artifactId, 100), name: strip(sbom.name, 100), format: sbom.format as SbomFormat } } : {}),
      signed: raw.signed === true,
      ...(raw.signed === true && typeof raw.keyId === 'string' ? { keyId: strip(raw.keyId, 100) } : {}),
      provenance: raw.provenance === true,
      ...(raw.provenance === true && typeof raw.provenanceArtifactId === 'string' ? { provenanceArtifactId: strip(raw.provenanceArtifactId, 100) } : {}),
    })
  }
  return { value: out }
}
