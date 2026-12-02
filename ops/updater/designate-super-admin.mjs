import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import lockfile from 'proper-lockfile'
import { atomicJSON, readJSON } from './store.mjs'

// Match the user store's legacy bootstrap restriction before persisting the account.
function legacyPasswordChangeRequired(user) {
  if (typeof user.mustChangePassword === 'boolean') return user.mustChangePassword
  if (user.mustChangePassword != null) throw new Error('Invalid password-change status')
  if (user.email.toLowerCase() !== 'admin@vyncicd.local') return false
  if (typeof user.passwordHash !== 'string' || !/^[a-f0-9]{64}$/i.test(user.passwordHash)
    || typeof user.passwordSalt !== 'string') throw new Error('Invalid legacy password record')
  const hash = crypto.pbkdf2Sync('changeme', user.passwordSalt, 100000, 32, 'sha256')
  return crypto.timingSafeEqual(hash, Buffer.from(user.passwordHash, 'hex'))
}

function designate() {
  const email = process.argv[2]?.trim().toLowerCase()
  if (!email || process.argv.length !== 3) {
    throw new Error('Usage: node ops/updater/designate-super-admin.mjs <admin-email>')
  }
  const directory = path.join(process.cwd(), 'data')
  const filename = path.join(directory, 'users.json')
  const auditFile = path.join(directory, 'audit.jsonl')
  const release = lockfile.lockSync(auditFile, { realpath: false })
  try {
    const stat = fs.lstatSync(filename)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('User store must be a regular, unlinked file')
    const users = readJSON(filename)
    if (!Array.isArray(users)) throw new Error('Invalid user store')
    const matches = users.filter(user => typeof user?.email === 'string' && user.email.toLowerCase() === email)
    if (matches.length !== 1 || matches[0].role !== 'admin' || matches[0].active === false) {
      throw new Error('Exactly one active admin with that email is required')
    }
    const target = matches[0]
    if (typeof target.id !== 'string' || !target.id) throw new Error('Invalid admin account ID')
    if (target.active != null && typeof target.active !== 'boolean') throw new Error('Invalid account status')
    if (users.some(user => user && user !== target && user.superAdmin === true)) {
      throw new Error('A different super-admin is already designated; operator review is required')
    }
    const sessionVersion = target.sessionVersion ?? 0
    if (!Number.isSafeInteger(sessionVersion) || sessionVersion < 0 || sessionVersion >= Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid account session version')
    }
    const mustChangePassword = legacyPasswordChangeRequired(target)
    if (target.superAdmin === true && target.active === true
      && typeof target.mustChangePassword === 'boolean' && target.sessionVersion === sessionVersion) {
      console.log('The account is already designated as super-admin.')
      return
    }

    const actor = (process.env.SUDO_USER || process.env.USER || process.env.USERNAME || 'local-operator').slice(0, 254)
    const audit = result => {
      const fd = fs.openSync(auditFile, 'a', 0o600)
      try {
        fs.writeFileSync(fd, `${JSON.stringify({
          id: crypto.randomUUID(), at: new Date().toISOString(), actor,
          action: 'user.super_admin.designate', result, detail: `Account ID: ${target.id}`,
        })}\n`)
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
    }
    let writeAttempted = false
    try {
      audit('requested')
      target.superAdmin = true
      target.active = true
      target.mustChangePassword = mustChangePassword
      target.sessionVersion = sessionVersion + 1
      writeAttempted = true
      atomicJSON(filename, users)
      audit('succeeded')
    } catch (error) {
      if (writeAttempted) {
        try { audit('unknown') } catch (auditError) {
          console.error('The designation audit could not be completed:', auditError.message)
        }
        throw new Error('Designation may be incomplete; inspect the user store and audit log before retrying', { cause: error })
      }
      throw error
    }
    console.log('Super-admin designated. The account must sign in again.')
  } finally { release() }
}

try { designate() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
