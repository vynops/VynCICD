import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
export const canonical = value => JSON.stringify(value)
const digestPattern = /^[a-f0-9]{64}$/
const fixedFiles = new Set([
  'package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json',
  'postcss.config.mjs', 'next-env.d.ts',
])

export function releasePath(name) {
  if (typeof name !== 'string' || name.length > 240
    || !/^[a-zA-Z0-9_()[\]./@-]+$/.test(name)
    || name.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))
    || /(?:^|\/)(?:migrations?|schema|secrets?|config)(?:[./-]|$)/i.test(name)
    || /(?:^|\/)(?:data|uploads?|backups?)(?:\/|$)/i.test(name)
    || /(?:\.pem|\.key|\.env|\.log)$/i.test(name)) {
    throw new Error(`Release contains a protected or invalid path: ${name}`)
  }
  if (!fixedFiles.has(name) && !['src', 'public', 'ops/updater'].includes(name)
    && !name.startsWith('src/') && !name.startsWith('public/')
    && !name.startsWith('ops/updater/')) throw new Error('Release path is outside application allowlist')
  return name
}

export function frozenPath(name) {
  return fixedFiles.has(name) || name.startsWith('ops/updater/') || name.startsWith('src/agent/')
}

export function safeFile(root, name) {
  releasePath(name)
  let current = root
  for (const part of name.split('/')) {
    current = path.join(current, part)
    if (!fs.existsSync(current)) {
      // lstat also detects dangling symlinks.
      try { fs.lstatSync(current) } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
    }
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink() || (!stat.isDirectory() && current !== path.join(root, ...name.split('/')))) {
      throw new Error(`Unsafe application path: ${name}`)
    }
  }
  return path.join(root, ...name.split('/'))
}

export function fileHash(root, name) {
  const filename = safeFile(root, name)
  try {
    const stat = fs.lstatSync(filename)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular unlinked application file: ${name}`)
    return sha256(fs.readFileSync(filename))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function validateManifest(manifest) {
  if (!manifest || manifest.schema !== 1 || manifest.product !== 'vyncicd'
    || typeof manifest.version !== 'string' || !/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)
    || !/^[a-f0-9]{40}$/.test(manifest.commit)
    || !Number.isFinite(Date.parse(manifest.publishedAt))
    || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)
    || !manifest.dataCompatibility || typeof manifest.dataCompatibility.confirmed !== 'boolean'
    || typeof manifest.dataCompatibility.statement !== 'string'
    || typeof manifest.dataCompatibility.migrations !== 'boolean') throw new Error('Invalid release manifest')
  const names = Object.keys(manifest.files)
  if (!names.length || names.length > 10000 || !names.includes('package.json') || !names.includes('package-lock.json')) {
    throw new Error('Incomplete release manifest')
  }
  const folded = new Set()
  for (const name of names) {
    releasePath(name)
    if (folded.has(name.toLowerCase())) throw new Error('Case-colliding release paths')
    folded.add(name.toLowerCase())
    const entry = manifest.files[name]
    if (!entry || !digestPattern.test(entry.sha256) || !Number.isSafeInteger(entry.size)
      || entry.size < 0 || entry.size > MAX_PACKAGE_BYTES) throw new Error('Invalid file digest or size')
    if (names.some(other => other !== name && other.startsWith(name + '/'))) throw new Error('Overlapping release paths')
  }
  return manifest
}

export function verifyEnvelope(envelope, publicKey) {
  validateManifest(envelope?.manifest)
  const key = crypto.createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519'
    || typeof envelope.signature !== 'string'
    || !crypto.verify(null, Buffer.from(canonical(envelope.manifest)), key, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('Publisher signature verification failed')
  }
  return envelope.manifest
}

export function verifyPackage(bundle, publicKey) {
  const manifest = verifyEnvelope(bundle, publicKey)
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)
    || Object.keys(bundle.files).length !== Object.keys(manifest.files).length) throw new Error('Package file list mismatch')
  let total = 0
  for (const [name, entry] of Object.entries(manifest.files)) {
    const encoded = bundle.files[name]
    if (typeof encoded !== 'string') throw new Error('Missing package content')
    const data = Buffer.from(encoded, 'base64')
    total += data.length
    if (total > MAX_PACKAGE_BYTES || data.toString('base64') !== encoded
      || data.length !== entry.size || sha256(data) !== entry.sha256) throw new Error('Package content hash mismatch')
  }
  return manifest
}

export function compare(root, baseline, next) {
  const added = [], changed = [], deleted = [], conflicts = [], blocked = []
  for (const name of Object.keys(collectFiles(root))) {
    if (!Object.hasOwn(baseline.files, name)) conflicts.push(name)
  }
  for (const name of new Set([...Object.keys(baseline.files), ...Object.keys(next.files)])) {
    const before = baseline.files[name]?.sha256 ?? null
    const after = next.files[name]?.sha256 ?? null
    const actual = fileHash(root, name)
    if (actual !== before && !conflicts.includes(name)) conflicts.push(name)
    if (before === after) continue
    if (frozenPath(name)) blocked.push(name)
    if (!before) added.push(name)
    else if (!after) deleted.push(name)
    else changed.push(name)
  }
  if (!next.dataCompatibility.confirmed || next.dataCompatibility.migrations
    || !next.dataCompatibility.statement.trim()) blocked.push('Publisher has not confirmed migration-free data compatibility')
  return { added, changed, deleted, conflicts, blocked }
}

export function collectFiles(root) {
  const files = {}
  function collect(name) {
    const filename = safeFile(root, name)
    const stat = fs.lstatSync(filename)
    if (stat.isSymbolicLink()) throw new Error('Cannot package symlinks')
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(filename).sort()) collect(`${name}/${child}`)
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Cannot package special or hard-linked files')
      files[name] = fs.readFileSync(filename).toString('base64')
    }
  }
  for (const name of [...fixedFiles, 'src', 'public', 'ops/updater'].sort()) {
    if (fs.existsSync(path.join(root, name))) collect(name)
  }
  return files
}

export function createPackage(root, metadata, privateKey) {
  const files = collectFiles(root)
  const manifest = {
    schema: 1, product: 'vyncicd', ...metadata,
    files: Object.fromEntries(Object.entries(files).map(([name, encoded]) => {
      const data = Buffer.from(encoded, 'base64')
      return [name, { sha256: sha256(data), size: data.length }]
    })),
  }
  validateManifest(manifest)
  const key = crypto.createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Publisher key must be Ed25519')
  const bundle = { manifest, signature: crypto.sign(null, Buffer.from(canonical(manifest)), key).toString('base64'), files }
  if (Buffer.byteLength(canonical(bundle)) > MAX_PACKAGE_BYTES) throw new Error('Release exceeds package size limit')
  return bundle
}
