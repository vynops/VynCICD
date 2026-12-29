import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { loadArtifactRecords, loadRuns, saveArtifactRecords, type ArtifactRecord, type TestReportSummary } from '@/lib/data-store'

// Build artifacts and test reports uploaded by runners. Files live outside the app's data directory;
// metadata goes through the regular load/save store.

export const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/
export const DEFAULT_ARTIFACT_EXPIRE_DAYS = 30
const MB = 1024 * 1024

export function artifactDir(): string {
  return path.resolve(process.env.VYNCICD_ARTIFACT_DIR || path.join(process.cwd(), '..', 'vyncicd-artifacts'))
}

export function maxArtifactBytes(): number {
  const mb = Number(process.env.VYNCICD_ARTIFACT_MAX_MB ?? 500)
  return (Number.isFinite(mb) && mb > 0 ? mb : 500) * MB
}

/** Absolute file path for a record, or null if it would escape the artifact directory. */
export function artifactFilePath(record: Pick<ArtifactRecord, 'file'>, root = artifactDir()): string | null {
  const resolved = path.resolve(root, record.file)
  return resolved.startsWith(root + path.sep) ? resolved : null
}

export function listArtifacts(runId: string): ArtifactRecord[] {
  return loadArtifactRecords().filter(a => a.runId === runId)
}

export function findArtifact(runId: string, artifactId: string): ArtifactRecord | undefined {
  return loadArtifactRecords().find(a => a.runId === runId && a.id === artifactId)
}

export class ArtifactTooLargeError extends Error {}
export class ArtifactUploadError extends Error {}

/** Uploads arrive in chunks (the app's request proxy truncates large bodies), appended in order to a part file. */
export const UPLOAD_ID_RE = /^[A-Za-z0-9-]{8,64}$/
export const MAX_CHUNK_BYTES = 8 * MB

function partFile(runId: string, uploadId: string, root: string): string {
  const safeRun = runId.replace(/[^A-Za-z0-9-]/g, '')
  const file = artifactFilePath({ file: `${safeRun}/${uploadId}.part` }, root)
  if (!safeRun || !UPLOAD_ID_RE.test(uploadId) || !file) throw new ArtifactUploadError('Invalid upload.')
  return file
}

export interface ChunkInput {
  runId: string
  uploadId: string
  /** Byte offset this chunk starts at; must equal the bytes received so far. */
  offset: number
  body: ReadableStream<Uint8Array> | null
  maxBytes?: number
}

/** Append one chunk; returns the total bytes received. */
export async function appendArtifactChunk(input: ChunkInput): Promise<number> {
  const root = artifactDir()
  const target = partFile(input.runId, input.uploadId, root)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const current = fs.existsSync(target) ? fs.statSync(target).size : 0
  if (input.offset !== current) throw new ArtifactUploadError(`Upload offset mismatch: expected ${current}.`)
  const limit = input.maxBytes ?? maxArtifactBytes()
  const chunks: Uint8Array[] = []
  let size = 0
  if (input.body) {
    const reader = input.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_CHUNK_BYTES) { await reader.cancel().catch(() => {}); throw new ArtifactUploadError('Chunk is too large.') }
      chunks.push(value)
    }
  }
  if (current + size > limit) {
    fs.rmSync(target, { force: true })
    throw new ArtifactTooLargeError(`Artifact exceeds ${Math.round(limit / MB)} MB.`)
  }
  fs.appendFileSync(target, Buffer.concat(chunks))
  return current + size
}

export interface FinalizeInput {
  runId: string
  uploadId: string
  stage: string
  name: string
  kind: ArtifactRecord['kind']
  expireDays?: number
  size: number
  sha256: string
}

/** Verify a completed upload against the runner's size and sha256, then record it (replacing a same-named upload). */
export function finalizeArtifact(input: FinalizeInput, now = new Date()): ArtifactRecord {
  const root = artifactDir()
  const part = partFile(input.runId, input.uploadId, root)
  if (!fs.existsSync(part)) {
    if (input.size !== 0) throw new ArtifactUploadError('Upload not found.')
    fs.mkdirSync(path.dirname(part), { recursive: true })
    fs.writeFileSync(part, '')
  }
  const size = fs.statSync(part).size
  const sha256 = hashFileSync(part)
  if (size !== input.size || sha256 !== input.sha256) {
    fs.rmSync(part, { force: true })
    throw new ArtifactUploadError('Upload is incomplete or corrupted (size/sha256 mismatch).')
  }
  const id = crypto.randomUUID()
  const file = `${path.basename(path.dirname(part))}/${id}.bin`
  const target = artifactFilePath({ file }, root)
  if (!target) throw new ArtifactUploadError('Invalid artifact location.')
  fs.renameSync(part, target)

  const days = input.expireDays && Number.isInteger(input.expireDays) && input.expireDays >= 1 && input.expireDays <= 365
    ? input.expireDays : DEFAULT_ARTIFACT_EXPIRE_DAYS
  const record: ArtifactRecord = {
    id, runId: input.runId, stage: input.stage, name: input.name, kind: input.kind, size, sha256,
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString(), file,
  }
  const records = loadArtifactRecords()
  const replaced = records.filter(a => a.runId === record.runId && a.stage === record.stage && a.name === record.name && a.kind === record.kind)
  for (const old of replaced) removeArtifactFile(old, root)
  saveArtifactRecords([...records.filter(a => !replaced.includes(a)), record])
  return record
}

function hashFileSync(file: string): string {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(MB)
    for (let read = fs.readSync(fd, buffer, 0, buffer.length, null); read > 0; read = fs.readSync(fd, buffer, 0, buffer.length, null)) {
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function removeArtifactFile(record: ArtifactRecord, root: string) {
  const file = artifactFilePath(record, root)
  if (file) fs.rmSync(file, { force: true })
}

/** Delete expired artifacts and artifacts of runs that no longer exist. Returns the number removed. */
export function pruneArtifacts(now = Date.now()): number {
  const root = artifactDir()
  const runIds = new Set(loadRuns().map(r => r.id))
  const records = loadArtifactRecords()
  const keep: ArtifactRecord[] = []
  let removed = 0
  for (const record of records) {
    if (Date.parse(record.expiresAt) <= now || !runIds.has(record.runId)) {
      removeArtifactFile(record, root)
      removed++
    } else keep.push(record)
  }
  if (removed) saveArtifactRecords(keep)
  // Drop abandoned partial uploads and empty run directories.
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, entry.name)
      try {
        for (const name of fs.readdirSync(dir)) {
          const file = path.join(dir, name)
          if (name.endsWith('.part') && now - fs.statSync(file).mtimeMs > 86_400_000) fs.rmSync(file, { force: true })
        }
        if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
      } catch { /* concurrent upload */ }
    }
  }
  return removed
}

export function startArtifactPruner(intervalMs = 60 * 60 * 1000): void {
  const g = globalThis as typeof globalThis & { __vyncicdArtifactPruner?: NodeJS.Timeout }
  if (g.__vyncicdArtifactPruner) return
  const tick = () => {
    try {
      const removed = pruneArtifacts()
      if (removed) console.log(`[artifacts] pruned ${removed} expired artifact(s)`)
    } catch (error) {
      console.error('[artifacts] prune failed', error instanceof Error ? error.message : error)
    }
  }
  g.__vyncicdArtifactPruner = setInterval(tick, intervalMs)
  g.__vyncicdArtifactPruner.unref?.()
  setTimeout(tick, 30_000).unref?.()
}

// ─── JUnit ────────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole
    }
    return ENTITIES[code.toLowerCase()] ?? whole
  })
}
function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`))
  return m ? decodeXml(m[2] ?? m[3] ?? '') : undefined
}

const MAX_FAILURES = 50

/** Summarise one or more JUnit XML documents: counts and the names of failed tests. */
export function parseJunitXml(xml: string | string[]): TestReportSummary {
  const docs = Array.isArray(xml) ? xml : [xml]
  const summary: TestReportSummary = { tests: 0, passed: 0, failed: 0, skipped: 0, failures: [] }
  for (const doc of docs) {
    const text = doc.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner: string) => inner.replace(/</g, '&lt;'))
    let suite: string | undefined
    const re = /<testsuite\b([^>]*)>|<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase\s*>)/g
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[1] !== undefined) { suite = attr(m[1], 'name'); continue }
      const tag = m[2]
      const body = m[4] ?? ''
      summary.tests++
      const failure = body.match(/<(failure|error)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1\s*>)/)
      if (failure) {
        summary.failed++
        if (summary.failures.length < MAX_FAILURES) {
          const name = attr(tag, 'name') ?? '(unnamed)'
          const classname = attr(tag, 'classname')
          const message = attr(failure[2], 'message') ?? decodeXml((failure[4] ?? '').trim()).split('\n')[0]
          summary.failures.push({
            ...(classname || suite ? { suite: classname || suite } : {}),
            name,
            ...(message ? { message: message.slice(0, 500) } : {}),
          })
        }
      } else if (/<skipped\b/.test(body)) summary.skipped++
      else summary.passed++
    }
  }
  return summary
}
