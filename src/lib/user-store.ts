import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'

export type UserRole = 'admin' | 'editor' | 'viewer'

export interface User {
  id: string
  email: string
  name: string
  role: UserRole
  passwordHash: string
  passwordSalt: string
  createdAt: string
  active: boolean
  lastLogin?: string
  mustChangePassword: boolean
  sessionVersion: number
  superAdmin?: boolean
  authProvider?: 'local' | 'oidc'
  externalId?: string     // OIDC subject (sub) bound to this account
}

const DATA_DIR = path.join(process.cwd(), 'data')
const USERS_FILE = path.join(DATA_DIR, 'users.json')

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
}

function readUsers(): User[] {
  let stored: User[] | undefined
  if (databaseEnabled()) {
    stored = dbLoad<User[]>('users.json') ?? []
  } else {
    ensureDir()
    if (!fs.existsSync(USERS_FILE)) return []
  }
  try {
    return (stored ?? JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')) as User[]).map(user => ({
      ...user,
      active: user.active !== false,
      mustChangePassword: user.mustChangePassword ?? (
        user.role === 'admin' && user.email.toLowerCase() === 'admin@vyncicd.local'
        && verifyPassword('changeme', user.passwordHash, user.passwordSalt)
      ),
      sessionVersion: user.sessionVersion ?? 0,
    }))
  } catch (error) {
    console.error('[auth] Unable to read user storage')
    throw error
  }
}

function writeUsers(users: User[]) {
  if (databaseEnabled()) return dbSave('users.json', users)
  ensureDir()
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8')
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex')
  return { hash, salt }
}

export function verifyPassword(password: string, hash: string, salt: string): boolean {
  const derived = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex')
  return crypto.timingSafeEqual(Buffer.from(derived, 'hex'), Buffer.from(hash, 'hex'))
}

export function listUsers(): User[] { return readUsers() }

export function findUserByEmail(email: string): User | null {
  return readUsers().find(u => u.email.toLowerCase() === email.toLowerCase()) ?? null
}

export function findUserById(id: string): User | null {
  return readUsers().find(u => u.id === id) ?? null
}

export function isSuperAdmin(user: User | null | undefined): boolean {
  return Boolean(user && user.superAdmin === true && user.role === 'admin' && user.active)
}

export function isDesignatedSuperAdmin(id: string): boolean {
  const designated = readUsers().filter(user => user.superAdmin === true)
  return designated.length === 1 && designated[0].id === id && isSuperAdmin(designated[0])
}

export function createUser(data: { email: string; name: string; role: UserRole; password: string }): User {
  const users = readUsers()
  if (users.find(u => u.email.toLowerCase() === data.email.toLowerCase())) throw new Error('Email already exists')
  const { hash, salt } = hashPassword(data.password)
  const user: User = {
    id: crypto.randomUUID(),
    email: data.email,
    name: data.name,
    role: data.role,
    passwordHash: hash,
    passwordSalt: salt,
    createdAt: new Date().toISOString(),
    active: true,
    mustChangePassword: false,
    sessionVersion: 0,
  }
  users.push(user)
  writeUsers(users)
  return user
}

export function updateUser(id: string, updates: Partial<Pick<User, 'name' | 'role' | 'active'> & { password?: string }>): User {
  const users = readUsers()
  const idx = users.findIndex(u => u.id === id)
  if (idx === -1) throw new Error('User not found')
  if (users[idx].superAdmin === true) {
    if (updates.role && updates.role !== 'admin') throw new Error('The super-admin must remain an admin')
    if (updates.active === false) throw new Error('The super-admin cannot be deactivated')
  }
  if (updates.name) users[idx].name = updates.name
  if (updates.role) users[idx].role = updates.role
  if (updates.active !== undefined) {
    const activeAdmins = users.filter(user => user.role === 'admin' && user.active)
    if (!updates.active && users[idx].role === 'admin' && activeAdmins.length <= 1) throw new Error('Cannot deactivate the last active admin')
    users[idx].active = updates.active
  }
  if (updates.password) {
    const { hash, salt } = hashPassword(updates.password)
    users[idx].passwordHash = hash
    users[idx].passwordSalt = salt
    users[idx].sessionVersion += 1
  }
  writeUsers(users)
  return users[idx]
}

export function changeInitialPassword(
  id: string, currentPassword: string, newPassword: string, sessionVersion: number
): { ok: true; user: User } | { ok: false; error: string } {
  const users = readUsers()
  const user = users.find(u => u.id === id)
  if (!user?.active || user.sessionVersion !== sessionVersion) {
    return { ok: false, error: 'Your session has expired. Please sign in again.' }
  }
  if (!user.mustChangePassword) return { ok: false, error: 'An initial password change is not required.' }
  if (!verifyPassword(currentPassword, user.passwordHash, user.passwordSalt)) {
    return { ok: false, error: 'Current password is incorrect.' }
  }
  if (newPassword.trim().length < 8 || newPassword.length > 128) {
    return { ok: false, error: 'Choose a password between 8 and 128 characters.' }
  }
  if (newPassword === 'changeme' || verifyPassword(newPassword, user.passwordHash, user.passwordSalt)) {
    return { ok: false, error: 'Choose a different password from the initial password.' }
  }
  const { hash, salt } = hashPassword(newPassword)
  user.passwordHash = hash
  user.passwordSalt = salt
  user.mustChangePassword = false
  user.sessionVersion += 1
  writeUsers(users)
  return { ok: true, user }
}

export function deleteUser(id: string): void {
  const users = readUsers()
  const user = users.find(u => u.id === id)
  if (!user) throw new Error('User not found')
  if (user.superAdmin === true) throw new Error('The super-admin cannot be deleted')
  const admins = users.filter(u => u.role === 'admin')
  if (user.role === 'admin' && admins.length <= 1) throw new Error('Cannot delete the last admin')
  writeUsers(users.filter(u => u.id !== id))
}

/** Seeds a default admin user if no users exist */
export function seedDefaultAdmin(): void {
  const users = readUsers()
  if (users.length > 0) return
  const email    = process.env.VYNCICD_ADMIN_EMAIL    ?? 'admin@vyncicd.local'
  const password = process.env.VYNCICD_ADMIN_PASSWORD ?? 'changeme'
  const { hash, salt } = hashPassword(password)
  const admin: User = {
    id: crypto.randomUUID(),
    email,
    name: 'Admin',
    role: 'admin',
    passwordHash: hash,
    passwordSalt: salt,
    createdAt: new Date().toISOString(),
    active: true,
    mustChangePassword: true,
    sessionVersion: 0,
    superAdmin: true,
  }
  writeUsers([admin])
}

/** Creates an account for a single sign-on identity. Its random password is never revealed, so it cannot sign in with a password. */
export function createExternalUser(data: { email: string; name: string; role: UserRole; externalId: string }): User {
  const users = readUsers()
  if (users.find(u => u.email.toLowerCase() === data.email.toLowerCase())) throw new Error('Email already exists')
  const { hash, salt } = hashPassword(crypto.randomBytes(32).toString('base64url'))
  const user: User = {
    id: crypto.randomUUID(),
    email: data.email,
    name: data.name,
    role: data.role,
    passwordHash: hash,
    passwordSalt: salt,
    createdAt: new Date().toISOString(),
    active: true,
    mustChangePassword: false,
    sessionVersion: 0,
    authProvider: 'oidc',
    externalId: data.externalId,
  }
  users.push(user)
  writeUsers(users)
  return user
}

/** Records a successful single sign-on: binds the identity and applies the mapped role and profile name. */
export function recordExternalLogin(id: string, update: { externalId: string; name?: string; role?: UserRole }): User {
  const users = readUsers()
  const user = users.find(u => u.id === id)
  if (!user) throw new Error('User not found')
  user.authProvider = 'oidc'
  user.externalId = update.externalId
  if (update.name) user.name = update.name
  if (update.role && update.role !== user.role) {
    const otherActiveAdmins = users.filter(u => u.id !== id && u.role === 'admin' && u.active).length
    // The super-admin and the last active admin keep admin, so an IdP change cannot lock everyone out.
    if (user.superAdmin !== true && (user.role !== 'admin' || otherActiveAdmins > 0)) user.role = update.role
  }
  user.lastLogin = new Date().toISOString()
  writeUsers(users)
  return user
}
