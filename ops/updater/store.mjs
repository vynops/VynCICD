import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function atomicJSON(filename, value) {
  const temporary = `${filename}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2))
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(temporary, filename)
  if (process.platform !== 'win32') {
    const dir = fs.openSync(path.dirname(filename), 'r')
    try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
  }
}

export function readJSON(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'))
}

export function loadConfig(filename = process.env.VYNCICD_UPDATER_CONFIG) {
  if (!filename) throw new Error('Updater is not configured; installation is disabled')
  if (!path.isAbsolute(filename)) throw new Error('Updater configuration path must be absolute')
  const config = readJSON(filename)
  for (const key of ['root', 'stateDir', 'publicKeyFile']) {
    if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error(`Invalid updater ${key}`)
    config[key] = fs.realpathSync(config[key])
  }
  const root = config.root + path.sep
  for (const value of [config.stateDir, config.publicKeyFile, fs.realpathSync(filename)]) {
    if (value === config.root || value.startsWith(root)) throw new Error('Updater trust and state must be outside application root')
  }
  if (fs.statSync(config.root).dev !== fs.statSync(config.stateDir).dev) throw new Error('Updater state must use the application filesystem')
  const health = new URL(config.healthUrl)
  if (health.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(health.hostname)
    || health.pathname !== '/api/health' || health.search || health.username || health.password) {
    throw new Error('Updater health URL must be a loopback /api/health endpoint')
  }
  return { ...config, configFile: filename, enabled: config.enabled === true, publicKey: fs.readFileSync(config.publicKeyFile, 'utf8') }
}

export function lock(config, name = 'control.lock') {
  const filename = path.join(config.stateDir, name)
  try { fs.mkdirSync(filename, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Updater is locked; interrupted work requires operator review')
    throw error
  }
  atomicJSON(path.join(filename, 'owner.json'), { pid: process.pid, createdAt: new Date().toISOString() })
  return () => {
    fs.unlinkSync(path.join(filename, 'owner.json'))
    fs.rmdirSync(filename)
  }
}

export const stateFile = config => path.join(config.stateDir, 'state.json')
export function readState(config) {
  try { return readJSON(stateFile(config)) } catch (error) {
    if (error.code === 'ENOENT') return { schema: 1, baseline: null, check: null, verification: null, job: null, audit: [] }
    throw error
  }
}
export const saveState = (config, state) => atomicJSON(stateFile(config), state)

export function audit(state, actor, action, result, detail = '') {
  state.audit.push({ id: crypto.randomUUID(), at: new Date().toISOString(), actor, action, result, detail })
}
