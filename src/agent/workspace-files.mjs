// Workspace file helpers for the runner: glob expansion, tar archives, artifact upload/download,
// JUnit report upload and the runner-local dependency cache. No third-party dependencies.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync,
  utimesSync, writeFileSync, createWriteStream,
} from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MB = 1024 * 1024
export const CHUNK_BYTES = 8 * MB
const JUNIT_MAX_BYTES = 20 * MB
const TAR_TIMEOUT_MS = 10 * 60 * 1000

// ── Globs ─────────────────────────────────────────────────────────────────────

const GLOB_CHARS = /[*?[]/

/** Convert a workspace glob (`**`, `*`, `?`) into an anchored RegExp over POSIX relative paths. */
export function globToRegExp(pattern) {
  let re = ''
  const p = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*') {
      if (p[i + 1] === '*') {
        const slash = p[i + 2] === '/'
        re += slash ? '(?:.*/)?' : '.*'
        i += slash ? 2 : 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

export function safeRelative(pattern) {
  return typeof pattern === 'string' && pattern.trim() && !pattern.startsWith('/') && !pattern.startsWith('-')
    && !pattern.includes('\\') && !pattern.includes('\0') && !pattern.split('/').includes('..')
}

function walk(root, relDir, out, limit) {
  let entries
  try { entries = readdirSync(path.join(root, relDir), { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (out.length >= limit) return
    if (relDir === '' && entry.name === '.git') continue
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.isDirectory()) walk(root, rel, out, limit)
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel)
  }
}

/**
 * Expand workspace-relative paths/globs to relative paths. Plain paths are returned as-is when they exist
 * (directories included whole); globs match files below their static prefix.
 */
export function expandGlobs(workDir, patterns, limit = 100000) {
  const found = new Set()
  for (const raw of patterns ?? []) {
    if (!safeRelative(raw)) continue
    const pattern = raw.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!GLOB_CHARS.test(pattern)) {
      if (existsSync(path.join(workDir, pattern))) found.add(pattern)
      continue
    }
    const segments = pattern.split('/')
    const staticParts = []
    for (const seg of segments) { if (GLOB_CHARS.test(seg)) break; staticParts.push(seg) }
    const base = staticParts.join('/')
    const files = []
    walk(workDir, base, files, limit)
    const re = globToRegExp(pattern)
    for (const file of files) if (re.test(file)) found.add(file)
  }
  return Array.from(found).sort()
}

/**
 * Same matching as expandGlobs, but over a list of relative file paths (e.g. listed inside a build pod).
 * Plain paths match a listed file or a directory containing listed files.
 */
export function matchFileList(fileList, patterns) {
  const found = new Set()
  for (const raw of patterns ?? []) {
    if (!safeRelative(raw)) continue
    const pattern = raw.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!GLOB_CHARS.test(pattern)) {
      if (fileList.some(f => f === pattern || f.startsWith(`${pattern}/`))) found.add(pattern)
      continue
    }
    const re = globToRegExp(pattern)
    for (const file of fileList) if (re.test(file)) found.add(file)
  }
  return Array.from(found).sort()
}

/** File patterns referenced by `{{hashFiles(...)}}` in a cache key template. */
export function hashFilesPatterns(template) {
  const out = []
  for (const m of String(template ?? '').matchAll(/\{\{\s*hashFiles\(([^)]*)\)\s*\}\}/g)) {
    for (const a of String(m[1]).matchAll(/'([^']*)'|"([^"]*)"/g)) out.push(a[1] ?? a[2])
  }
  return out
}

// ── tar ───────────────────────────────────────────────────────────────────────

/** Create a gzip tarball of `relPaths` (relative to workDir). Returns its size, or throws when over `maxBytes`. */
export async function createTarball(workDir, relPaths, outFile, maxBytes) {
  const listFile = `${outFile}.list`
  writeFileSync(listFile, relPaths.join('\0') + '\0')
  try {
    await execFileAsync('tar', ['-czf', outFile, '-C', workDir, '--null', '-T', listFile], { timeout: TAR_TIMEOUT_MS, maxBuffer: 4 * MB })
  } finally {
    rmSync(listFile, { force: true })
  }
  const size = statSync(outFile).size
  if (maxBytes && size > maxBytes) {
    rmSync(outFile, { force: true })
    throw new Error(`archive is ${(size / MB).toFixed(1)} MB, over the ${Math.round(maxBytes / MB)} MB limit`)
  }
  return size
}

/**
 * Extract a gzip tarball into workDir. With `noLinks`, archives containing symbolic or hard links are
 * refused: a link extracted from untrusted content could point outside workDir, and a later member (or a
 * later archive extracted into the same directory) would then be written through it onto the runner host.
 */
export async function extractTarball(file, workDir, { noLinks = false } = {}) {
  if (noLinks) {
    const { stdout } = await execFileAsync('tar', ['-tvzf', file], { timeout: TAR_TIMEOUT_MS, maxBuffer: 64 * MB })
    if (String(stdout).split('\n').some(line => line[0] === 'l' || line[0] === 'h')) {
      throw new Error('archive contains symbolic or hard links, which are not allowed for untrusted runs')
    }
  }
  await execFileAsync('tar', ['--no-same-owner', '-xzf', file, '-C', workDir], { timeout: TAR_TIMEOUT_MS, maxBuffer: 4 * MB })
}

/** True when `rel` inside workDir is a regular file (not a symlink) whose real path stays inside workDir. */
function containedRegularFile(workDir, rel, maxBytes) {
  try {
    const full = path.join(workDir, rel)
    const s = lstatSync(full)
    if (!s.isFile() || s.size > maxBytes) return false
    const root = realpathSync(workDir)
    const real = realpathSync(full)
    return real === root || real.startsWith(root + path.sep)
  } catch {
    return false
  }
}

export function sha256File(file) {
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(MB)
    for (let n = readSync(fd, buffer, 0, buffer.length, null); n > 0; n = readSync(fd, buffer, 0, buffer.length, null)) hash.update(buffer.subarray(0, n))
  } finally { closeSync(fd) }
  return hash.digest('hex')
}

// ── Upload / download ─────────────────────────────────────────────────────────

/**
 * Upload a file in chunks to /api/runner/artifacts and finalize it with its size and sha256.
 * `api` is `(path, init) => Promise<Response>` with the runner token already applied.
 */
export async function uploadFile(api, { runId, stage, name, kind, expireDays, file }) {
  const uploadId = randomUUID()
  const base = `/api/runner/artifacts?runId=${encodeURIComponent(runId)}&stage=${encodeURIComponent(stage)}&uploadId=${uploadId}&kind=${kind}`
  const size = statSync(file).size
  const fd = openSync(file, 'r')
  try {
    let offset = 0
    const buffer = Buffer.alloc(CHUNK_BYTES)
    while (offset < size) {
      const n = readSync(fd, buffer, 0, buffer.length, offset)
      if (n <= 0) break
      const res = await api(`${base}&offset=${offset}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buffer.subarray(0, n),
      })
      if (!res.ok) throw new Error(`upload chunk failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`)
      offset += n
    }
  } finally { closeSync(fd) }
  const sha256 = sha256File(file)
  const finalUrl = `${base}&final=1&name=${encodeURIComponent(name)}&size=${size}&sha256=${sha256}${expireDays ? `&expireDays=${expireDays}` : ''}`
  const res = await api(finalUrl, { method: 'POST' })
  if (!res.ok) throw new Error(`upload finalize failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`)
  return res.json()
}

export async function downloadFile(api, url, outFile) {
  const res = await api(url, {})
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(outFile))
}

/** Archive a stage's declared artifact paths and upload them. Returns a log line. */
export async function uploadStageArtifacts(api, { run, stage, workDir, tmpDir, maxBytes }) {
  const spec = stage.artifacts
  if (!spec?.paths?.length) return null
  const files = expandGlobs(workDir, spec.paths)
  if (!files.length) return `[artifacts] no files matched ${spec.paths.join(', ')}`
  mkdirSync(tmpDir, { recursive: true })
  const out = path.join(tmpDir, `${randomUUID()}.tgz`)
  try {
    const size = await createTarball(workDir, files, out, maxBytes)
    await uploadFile(api, { runId: run.id, stage: stage.name, name: 'artifacts.tar.gz', kind: 'artifact', expireDays: spec.expireDays, file: out })
    return `[artifacts] uploaded ${files.length} path(s), ${(size / MB).toFixed(2)} MB`
  } finally {
    rmSync(out, { force: true })
  }
}

/** Upload JUnit XML files matched by `reports.junit`. Returns log lines. */
export async function uploadJunitReports(api, { run, stage, workDir }) {
  const pattern = stage.reports?.junit
  if (!pattern) return []
  // lstat + realpath: a report path that is a symlink (e.g. committed by a fork) must not upload runner files.
  const files = expandGlobs(workDir, [pattern]).filter(f => containedRegularFile(workDir, f, JUNIT_MAX_BYTES)).slice(0, 50)
  if (!files.length) return [`[reports] no JUnit files matched ${pattern}`]
  const lines = []
  let last = null
  for (const [i, file] of files.entries()) {
    const name = `junit-${i + 1}-${path.basename(file).replace(/[^A-Za-z0-9._-]/g, '_')}`.slice(0, 100)
    last = await uploadFile(api, { runId: run.id, stage: stage.name, name, kind: 'junit', file: path.join(workDir, file) })
  }
  const r = last?.testReport
  lines.push(r
    ? `[reports] ${files.length} JUnit file(s): ${r.tests} tests, ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`
    : `[reports] uploaded ${files.length} JUnit file(s)`)
  return lines
}

/** Download and extract artifacts produced by `stageNames` of this run into the workspace. */
export async function restoreStageArtifacts(api, { run, stageNames, workDir, tmpDir }) {
  if (!stageNames.length) return []
  const res = await api(`/api/runner/artifacts?runId=${encodeURIComponent(run.id)}`, {})
  if (!res.ok) throw new Error(`artifact list failed (${res.status})`)
  const { artifacts = [] } = await res.json()
  const wanted = artifacts.filter(a => a.kind === 'artifact' && stageNames.includes(a.stage))
  const lines = []
  mkdirSync(tmpDir, { recursive: true })
  for (const artifact of wanted) {
    const out = path.join(tmpDir, `${randomUUID()}.tgz`)
    try {
      await downloadFile(api, `/api/runner/artifacts?runId=${encodeURIComponent(run.id)}&id=${encodeURIComponent(artifact.id)}`, out)
      if (sha256File(out) !== artifact.sha256) throw new Error(`checksum mismatch for ${artifact.stage}/${artifact.name}`)
      await extractTarball(out, workDir, { noLinks: run.untrusted === true })
    } finally {
      rmSync(out, { force: true })
    }
  }
  return lines
}

// ── Cache ─────────────────────────────────────────────────────────────────────

/** Resolve `{{hashFiles('glob', ...)}}` and `${VAR}` in a cache key template. */
export function resolveCacheKey(template, workDir, env = {}) {
  return String(template)
    .replace(/\{\{\s*hashFiles\(([^)]*)\)\s*\}\}/g, (_, args) => {
      const patterns = Array.from(String(args).matchAll(/'([^']*)'|"([^"]*)"/g)).map(m => m[1] ?? m[2])
      const files = expandGlobs(workDir, patterns).filter(f => { try { return statSync(path.join(workDir, f)).isFile() } catch { return false } })
      if (!files.length) return 'nofiles'
      const hash = createHash('sha256')
      for (const f of files) { hash.update(f); hash.update('\0'); hash.update(readFileSync(path.join(workDir, f))) }
      return hash.digest('hex').slice(0, 16)
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key) => env[key] ?? whole)
}

/** Cache entries are scoped to pipeline + branch so other branches cannot poison them. */
export function cacheEntryId(run, resolvedKey) {
  return createHash('sha256').update(`${run.pipelineId}\n${run.branch}\n${resolvedKey}`).digest('hex')
}

/** `keyDir` (default workDir) is where `hashFiles()` inputs are read; the entry is extracted into workDir. */
export async function restoreCache({ cacheDir, run, stage, workDir, env, keyDir = workDir }) {
  const key = resolveCacheKey(stage.cache.key, keyDir, env)
  const id = cacheEntryId(run, key)
  const file = path.join(cacheDir, `${id}.tgz`)
  if (!existsSync(file)) return { hit: false, id, key }
  await extractTarball(file, workDir)
  const now = new Date()
  try { utimesSync(file, now, now) } catch { /* best effort */ }
  return { hit: true, id, key }
}

export async function saveCache({ cacheDir, run, stage, workDir, id, key, maxBytes }) {
  const files = expandGlobs(workDir, stage.cache.paths)
  if (!files.length) return `[cache] nothing to save for ${stage.cache.paths.join(', ')}`
  mkdirSync(cacheDir, { recursive: true })
  const tmp = path.join(cacheDir, `${id}.${randomUUID()}.tmp`)
  try {
    const size = await createTarball(workDir, files, tmp, maxBytes)
    renameSync(tmp, path.join(cacheDir, `${id}.tgz`))
    writeFileSync(path.join(cacheDir, `${id}.json`), JSON.stringify({ key, pipelineId: run.pipelineId, branch: run.branch, size, createdAt: new Date().toISOString() }))
    return `[cache] saved ${key} (${(size / MB).toFixed(2)} MB)`
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** Least-recently-used pruning down to `maxBytes`. Returns the number of entries removed. */
export function pruneCache(cacheDir, maxBytes) {
  if (!existsSync(cacheDir)) return 0
  const entries = readdirSync(cacheDir)
    .filter(f => f.endsWith('.tgz'))
    .map(f => { const s = statSync(path.join(cacheDir, f)); return { f, size: s.size, used: s.mtimeMs } })
    .sort((a, b) => a.used - b.used)
  let total = entries.reduce((sum, e) => sum + e.size, 0)
  let removed = 0
  for (const e of entries) {
    if (total <= maxBytes) break
    rmSync(path.join(cacheDir, e.f), { force: true })
    rmSync(path.join(cacheDir, e.f.replace(/\.tgz$/, '.json')), { force: true })
    total -= e.size
    removed++
  }
  return removed
}
