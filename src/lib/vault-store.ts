import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { PipelineRun } from '@/lib/data-store'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'

export type SecretScope = 'pipeline' | 'environment'

export interface StoredSecret {
  id: string
  scope: SecretScope
  scopeId: string          // pipeline id, or environment name
  name: string
  iv: string
  tag: string
  ciphertext: string
  createdAt: string
  updatedAt: string
  updatedBy: string
}

export type SecretSummary = Omit<StoredSecret, 'iv' | 'tag' | 'ciphertext'>

export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/
export const MAX_SECRET_BYTES = 32 * 1024
const RESERVED = new Set([
  'CI', 'COMMIT', 'BRANCH', 'REPO_FULL', 'REPO_SLUG', 'REGISTRY', 'IMAGE', 'K8S_IMAGE', 'KUBECONFIG',
  'DEPLOY_ENV', 'DEPLOY_CLUSTER', 'DEPLOY_URL', 'PATH', 'HOME', 'USER', 'SHELL', 'PWD',
  'RUNNER_SECRET', 'VYNCICD_SECRET', 'VYNCICD_URL', 'VYNCICD_ENCRYPTION_KEY', 'NODE_OPTIONS', 'LD_PRELOAD',
])

const dataDir = () => path.join(process.cwd(), 'data')
const secretsFile = () => path.join(dataDir(), 'secrets.json')
const keyFile = () => path.join(dataDir(), 'secrets.key')

function writePrivate(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** 32-byte key from VYNCICD_ENCRYPTION_KEY, or a generated key kept in data/secrets.key (mode 600). */
export function encryptionKey(): Buffer {
  const fromEnv = process.env.VYNCICD_ENCRYPTION_KEY?.trim()
  if (fromEnv) {
    const decoded = Buffer.from(fromEnv, 'base64')
    return decoded.length === 32 ? decoded : crypto.createHash('sha256').update(fromEnv).digest()
  }
  const file = keyFile()
  if (fs.existsSync(file)) {
    const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64')
    if (key.length !== 32) throw new Error('data/secrets.key is not a valid 32-byte base64 key.')
    return key
  }
  const key = crypto.randomBytes(32)
  writePrivate(file, key.toString('base64'))
  return key
}

function aad(scope: SecretScope, scopeId: string, name: string) {
  return Buffer.from(`${scope}:${scopeId}:${name}`, 'utf8')
}

function encrypt(value: string, scope: SecretScope, scopeId: string, name: string) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv)
  cipher.setAAD(aad(scope, scopeId, name))
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }
}

function decrypt(secret: StoredSecret): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(secret.iv, 'base64'))
  decipher.setAAD(aad(secret.scope, secret.scopeId, secret.name))
  decipher.setAuthTag(Buffer.from(secret.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(secret.ciphertext, 'base64')), decipher.final()]).toString('utf8')
}

function loadAll(): StoredSecret[] {
  if (databaseEnabled()) {
    const stored = dbLoad<unknown>('secrets.json') ?? []
    if (!Array.isArray(stored)) throw new Error('Stored secrets are not a list.')
    return stored as StoredSecret[]
  }
  const file = secretsFile()
  if (!fs.existsSync(file)) return []
  // A corrupt secrets file must fail loudly; silently returning [] would drop every secret on the next save.
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
  if (!Array.isArray(parsed)) throw new Error('data/secrets.json is not a list.')
  return parsed as StoredSecret[]
}

function saveAll(secrets: StoredSecret[]) {
  if (databaseEnabled()) return dbSave('secrets.json', secrets)
  writePrivate(secretsFile(), JSON.stringify(secrets, null, 2))
}

export function summarize({ iv: _iv, tag: _tag, ciphertext: _c, ...rest }: StoredSecret): SecretSummary {
  void _iv; void _tag; void _c
  return rest
}

export function listSecrets(scope?: SecretScope, scopeId?: string): SecretSummary[] {
  return loadAll()
    .filter(s => (!scope || s.scope === scope) && (!scopeId || s.scopeId === scopeId))
    .map(summarize)
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function getSecret(id: string): SecretSummary | undefined {
  const found = loadAll().find(s => s.id === id)
  return found && summarize(found)
}

export function validateSecretInput(body: unknown): { value: { scope: SecretScope; scopeId: string; name: string; value: string } } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid secret details.' }
  const b = body as Record<string, unknown>
  const scope = b.scope === 'pipeline' || b.scope === 'environment' ? b.scope : null
  if (!scope) return { error: 'scope must be "pipeline" or "environment".' }
  const scopeId = typeof b.scopeId === 'string' ? b.scopeId.trim() : ''
  if (!scopeId) return { error: 'scopeId is required.' }
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!SECRET_NAME_RE.test(name)) return { error: 'Secret names must be UPPER_SNAKE_CASE (letters, digits, underscore; not starting with a digit).' }
  if (RESERVED.has(name)) return { error: `"${name}" is a reserved runner variable and cannot be used as a secret name.` }
  if (typeof b.value !== 'string' || !b.value) return { error: 'A secret value is required.' }
  if (Buffer.byteLength(b.value, 'utf8') > MAX_SECRET_BYTES) return { error: 'Secret values are limited to 32 KB.' }
  return { value: { scope, scopeId, name, value: b.value } }
}

/** Create or replace a secret (by scope + name). Values are never returned. */
export function upsertSecret(input: { scope: SecretScope; scopeId: string; name: string; value: string }, actor: string): { secret: SecretSummary; created: boolean } {
  const all = loadAll()
  const now = new Date().toISOString()
  const idx = all.findIndex(s => s.scope === input.scope && s.scopeId === input.scopeId && s.name === input.name)
  const encrypted = encrypt(input.value, input.scope, input.scopeId, input.name)
  if (idx === -1) {
    const secret: StoredSecret = {
      id: crypto.randomUUID(), scope: input.scope, scopeId: input.scopeId, name: input.name,
      ...encrypted, createdAt: now, updatedAt: now, updatedBy: actor,
    }
    saveAll([...all, secret])
    return { secret: summarize(secret), created: true }
  }
  all[idx] = { ...all[idx], ...encrypted, updatedAt: now, updatedBy: actor }
  saveAll(all)
  return { secret: summarize(all[idx]), created: false }
}

export function deleteSecret(id: string): SecretSummary | undefined {
  const all = loadAll()
  const found = all.find(s => s.id === id)
  if (!found) return undefined
  saveAll(all.filter(s => s.id !== id))
  return summarize(found)
}

/** Drop every secret owned by a deleted pipeline or environment. */
export function deleteScopeSecrets(scope: SecretScope, scopeId: string) {
  const all = loadAll()
  const kept = all.filter(s => !(s.scope === scope && s.scopeId === scopeId))
  if (kept.length !== all.length) saveAll(kept)
}

export interface RunSecrets {
  pipeline: Record<string, string>
  environments: Record<string, Record<string, string>>
}

/** Decrypted secrets a run may use: pipeline secrets, plus environment secrets for its deploy stages. */
export function secretsForRun(run: Pick<PipelineRun, 'pipelineId' | 'stages'>): RunSecrets {
  const envNames = new Set(run.stages.filter(s => s.type === 'deploy' && s.environment).map(s => s.environment!))
  const result: RunSecrets = { pipeline: {}, environments: {} }
  for (const secret of loadAll()) {
    if (secret.scope === 'pipeline' && secret.scopeId === run.pipelineId) {
      result.pipeline[secret.name] = decrypt(secret)
    } else if (secret.scope === 'environment' && envNames.has(secret.scopeId)) {
      (result.environments[secret.scopeId] ??= {})[secret.name] = decrypt(secret)
    }
  }
  return result
}

/** Replace every secret value (4+ characters) found in log lines with ***. */
export function maskSecrets(lines: string[], values: string[]): string[] {
  const needles = Array.from(new Set(values.flatMap(v => [v, ...v.split(/\r?\n/).map(part => part.trim())]).filter(v => v.length >= 4)))
    .sort((a, b) => b.length - a.length)
  if (!needles.length) return lines
  return lines.map(line => needles.reduce((out, v) => out.split(v).join('***'), line))
}

export function runSecretValues(secrets: RunSecrets): string[] {
  return [...Object.values(secrets.pipeline), ...Object.values(secrets.environments).flatMap(e => Object.values(e))]
}
