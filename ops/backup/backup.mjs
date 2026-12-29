#!/usr/bin/env node
// VynCICD data backup and restore.
//   node ops/backup/backup.mjs backup  [--data ./data] [--out ./backups] [--keep 14] [--files]
//   node ops/backup/backup.mjs verify  --archive <file>
//   node ops/backup/backup.mjs restore --archive <file> [--data ./data] --yes
// With VYNCICD_DATABASE_URL set, `backup` exports the PostgreSQL documents (one consistent snapshot) plus
// data/secrets.key; `--files` forces a plain data/ backup. Restoring a database backup: restore into a new
// directory, then `node ops/postgres/pg-tool.mjs import --data <dir>`.
// Archives contain data/ (including secrets.key, so keep them private) and an
// internal SHA-256 manifest; a <archive>.sha256 sidecar protects the archive itself.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MANIFEST = 'BACKUP-MANIFEST.json'
const ARCHIVE_RE = /^vyncicd-data-\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/

const sha256File = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function listFiles(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    // Filesystem bookkeeping at the root of a mounted volume (e.g. a Kubernetes PVC); not VynCICD data.
    if (dir === base && entry.isDirectory() && entry.name === 'lost+found') continue
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else if (entry.isFile() && !entry.name.endsWith('.tmp')) out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

function tar(args, cwd) {
  const result = spawnSync('tar', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`tar ${args[0]} failed: ${(result.stderr || result.error?.message || '').trim()}`)
}

function stamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

const inDir = (dir, rel) => path.join(dir, ...rel.split('/'))

export function createBackup({ dataDir, outDir, keep = 14, now = new Date() }) {
  if (!fs.existsSync(dataDir)) throw new Error(`Data directory not found: ${dataDir}`)
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(outDir, 0o700) } catch { /* best effort on non-POSIX */ }
  let name = `vyncicd-data-${stamp(now)}.tar.gz`
  for (let n = 1; fs.existsSync(path.join(outDir, name)); n++) name = `vyncicd-data-${stamp(now)}-${n}.tar.gz`
  const archive = path.join(outDir, name)

  // Snapshot first so the manifest describes exactly what is archived.
  const stage = fs.mkdtempSync(path.join(outDir, '.stage-'))
  try {
    const files = listFiles(dataDir)
    for (const rel of files) {
      fs.mkdirSync(path.dirname(inDir(stage, rel)), { recursive: true })
      fs.copyFileSync(inDir(dataDir, rel), inDir(stage, rel))
    }
    const manifest = {
      format: 1, createdAt: now.toISOString(),
      files: files.map(rel => ({ path: rel, sha256: sha256File(inDir(stage, rel)), bytes: fs.statSync(inDir(stage, rel)).size })),
    }
    fs.writeFileSync(path.join(stage, MANIFEST), JSON.stringify(manifest, null, 2))
    tar(['-czf', path.resolve(archive), '.'], stage)
    fs.chmodSync(archive, 0o600)
    fs.writeFileSync(`${archive}.sha256`, `${sha256File(archive)}  ${name}\n`, { mode: 0o600 })
    return { archive, files: manifest.files.length, removed: prune(outDir, keep) }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

export function prune(outDir, keep) {
  if (!(keep > 0)) return []
  const archives = fs.readdirSync(outDir).filter(f => ARCHIVE_RE.test(f)).sort().reverse()
  const removed = archives.slice(keep)
  for (const name of removed) {
    fs.rmSync(path.join(outDir, name), { force: true })
    fs.rmSync(path.join(outDir, `${name}.sha256`), { force: true })
  }
  return removed
}

/** Verify the checksum sidecar and every file hash; returns the extracted directory (caller owns it). */
export function verifyBackup(archive, extractPrefix) {
  const sidecar = `${archive}.sha256`
  if (!fs.existsSync(sidecar)) throw new Error(`Missing checksum file: ${sidecar}`)
  const expected = fs.readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]
  if (expected !== sha256File(archive)) throw new Error('Archive checksum mismatch; the backup is corrupt or was modified.')
  const dir = fs.mkdtempSync(extractPrefix)
  try {
    tar(['-xzf', path.resolve(archive)], dir)
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'))
    const listed = new Set(manifest.files.map(f => f.path))
    for (const file of manifest.files) {
      const full = inDir(dir, file.path)
      if (!fs.existsSync(full) || sha256File(full) !== file.sha256) throw new Error(`File failed verification: ${file.path}`)
    }
    const extra = listFiles(dir).filter(f => f !== MANIFEST && !listed.has(f))
    if (extra.length) throw new Error(`Archive contains unlisted files: ${extra.join(', ')}`)
    fs.rmSync(path.join(dir, MANIFEST))
    return { dir, files: manifest.files.length, createdAt: manifest.createdAt }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

/** Replace dataDir with a verified backup; the previous data is kept as <dataDir>.pre-restore-<stamp>. */
export function restoreBackup({ archive, dataDir, now = new Date() }) {
  const resolved = path.resolve(dataDir)
  const verified = verifyBackup(archive, `${resolved}.restore-`)
  const previous = fs.existsSync(resolved) ? `${resolved}.pre-restore-${stamp(now)}` : null
  if (previous) fs.renameSync(resolved, previous)
  try {
    fs.renameSync(verified.dir, resolved)
  } catch (error) {
    if (previous) fs.renameSync(previous, resolved)
    fs.rmSync(verified.dir, { recursive: true, force: true })
    throw error
  }
  try {
    fs.chmodSync(resolved, 0o700)
    if (fs.existsSync(path.join(resolved, 'secrets.key'))) fs.chmodSync(path.join(resolved, 'secrets.key'), 0o600)
  } catch { /* best effort on non-POSIX */ }
  return { files: verified.files, createdAt: verified.createdAt, previous }
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2)
      out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
    } else out._.push(argv[i])
  }
  return out
}

/** With VYNCICD_DATABASE_URL set, back up the database (exported as data files) plus the on-disk encryption key. */
async function createDatabaseBackup({ dataDir, outDir, keep }) {
  const { exportData } = await import('../postgres/pg-tool.mjs')
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: process.env.VYNCICD_DATABASE_URL })
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const stage = fs.mkdtempSync(path.join(outDir, '.export-'))
  await client.connect()
  try {
    // REPEATABLE READ gives one consistent snapshot across all collections.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await exportData(client, stage)
    await client.query('COMMIT')
    const key = path.join(dataDir, 'secrets.key')
    if (fs.existsSync(key)) fs.copyFileSync(key, path.join(stage, 'secrets.key'))
    return createBackup({ dataDir: stage, outDir, keep })
  } finally {
    await client.end().catch(() => undefined)
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const command = opts._[0]
  const dataDir = path.resolve(opts.data || 'data')
  if (command === 'backup') {
    const keep = Number(opts.keep ?? 14)
    if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a positive integer.')
    const outDir = path.resolve(opts.out || 'backups')
    const useDb = Boolean(process.env.VYNCICD_DATABASE_URL) && opts.files !== true
    const result = useDb ? await createDatabaseBackup({ dataDir, outDir, keep }) : createBackup({ dataDir, outDir, keep })
    console.log(`Backup written (${useDb ? 'database' : 'files'}): ${result.archive} (${result.files} files)${result.removed.length ? `; pruned ${result.removed.length}` : ''}`)
  } else if (command === 'verify') {
    if (!opts.archive) throw new Error('--archive is required.')
    const archive = path.resolve(opts.archive)
    const result = verifyBackup(archive, path.join(path.dirname(archive), '.verify-'))
    fs.rmSync(result.dir, { recursive: true, force: true })
    console.log(`Backup verified: ${result.files} files, created ${result.createdAt}`)
  } else if (command === 'restore') {
    if (!opts.archive) throw new Error('--archive is required.')
    if (opts.yes !== true) throw new Error('Restore replaces the data directory. Stop VynCICD first (pm2 stop vyncicd vyncicd-runner), then re-run with --yes.')
    const result = restoreBackup({ archive: path.resolve(opts.archive), dataDir })
    console.log(`Restored ${result.files} files from ${result.createdAt}.${result.previous ? ` Previous data kept at ${result.previous}` : ''}`)
  } else {
    console.error('Usage: backup.mjs backup|verify|restore [--data DIR] [--out DIR] [--keep N] [--archive FILE] [--yes]')
    process.exitCode = 2
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[backup] ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  })
}
