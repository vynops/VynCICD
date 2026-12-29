import { NextRequest, NextResponse } from 'next/server'
import { findUserByEmail } from '@/lib/user-store'
import { verifyPassword } from '@/lib/user-store'
import { createSession, sessionCookieName } from '@/lib/auth'
import { seedDefaultAdmin } from '@/lib/user-store'
import { seedIfEmpty } from '@/lib/seed'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { getSettings } from '@/lib/settings-store'
import { passwordLoginAllowed } from '@/lib/oidc'

export async function POST(req: NextRequest) {
  seedDefaultAdmin()
  seedIfEmpty()
  let body: unknown
  try { body = await req.json() } catch {
    recordAuditBestEffort('unknown', 'auth.login', 'failed', 'reason=invalid_request', req)
    return NextResponse.json({ error: 'Invalid email or password.' }, { status: 400 })
  }
  const email = body && typeof body === 'object' && 'email' in body && typeof body.email === 'string'
    ? body.email.trim().slice(0, 254) : ''
  const password = body && typeof body === 'object' && 'password' in body && typeof body.password === 'string'
    ? body.password : ''
  if (!email || !password) {
    recordAuditBestEffort(email || 'unknown', 'auth.login', 'failed', 'reason=missing_credentials', req)
    return NextResponse.json({ error: 'Email and password required.' }, { status: 400 })
  }
  const user = findUserByEmail(email)
  if (!user || !verifyPassword(password, user.passwordHash, user.passwordSalt)) {
    recordAuditBestEffort(user?.id ?? email, 'auth.login', 'failed', 'reason=invalid_credentials', req)
    return NextResponse.json({ error: 'Invalid credentials.' }, { status: 401 })
  }
  if (!user.active) {
    recordAuditBestEffort(user.id, 'auth.login', 'denied', 'reason=account_inactive', req)
    return NextResponse.json({ error: 'This account has been deactivated.' }, { status: 403 })
  }
  const sso = getSettings()
  if (!passwordLoginAllowed(sso, user)) {
    recordAuditBestEffort(user.id, 'auth.login', 'denied', 'reason=password_login_disabled', req)
    return NextResponse.json({ error: `Password sign-in is disabled. Use "Sign in with ${sso.oidcDisplayName || 'SSO'}".` }, { status: 403 })
  }
  const token = await createSession({
    id: user.id, email: user.email, name: user.name, role: user.role,
    mustChangePassword: user.mustChangePassword, sessionVersion: user.sessionVersion,
  })
  recordAuditBestEffort(user.id, 'auth.login', 'succeeded', '', req)
  const res = NextResponse.json({ ok: true, mustChangePassword: user.mustChangePassword })
  res.cookies.set(sessionCookieName(), token, { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 7 * 86400 })
  return res
}
