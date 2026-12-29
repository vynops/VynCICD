import { NextRequest, NextResponse } from 'next/server'
import { jwtVerify } from 'jose'
import { MissingSecretError, runnerTokenValid, sessionSecret } from '@/lib/server-secrets'
import { haUnavailable } from '@/lib/ha-state'

const PUBLIC_PATHS = ['/login', '/api/auth/login', '/api/auth/logout', '/api/auth/oidc']
const RUNNER_API_PATHS = ['/api/runner', '/api/runs', '/api/webhooks', '/api/alerts/incoming', '/api/deployments', '/api/security']

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.some(p => pathname === p || pathname.startsWith(p + '/'))
}

function isRunnerPath(pathname: string): boolean {
  return RUNNER_API_PATHS.some(p => pathname === p || pathname.startsWith(p + '/'))
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl
  // HA standby/fenced instances refuse all traffic (including /api/health) so load balancers use the leader.
  const standby = haUnavailable()
  if (standby) return NextResponse.json(standby, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' } })
  if (pathname === '/api/health' && request.method === 'GET') return NextResponse.next()
  if (isPublic(pathname)) return NextResponse.next()

  // Allow runner agent and webhook calls through (they use x-runner-token header)
  if (isRunnerPath(pathname) && request.headers.has('x-runner-token')) {
    if (!runnerTokenValid(request.headers.get('x-runner-token'))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    return NextResponse.next()
  }

  // Allow Gitea webhook posts (no runner token, but verified via HMAC in handler)
  if (pathname.startsWith('/api/webhooks/') && request.method === 'POST') {
    return NextResponse.next()
  }

  // Allow AlertManager webhook posts
  if (pathname === '/api/alerts/incoming' && request.method === 'POST') {
    return NextResponse.next()
  }

  const token = request.cookies.get('vyncicd_session')?.value
  if (!token) {
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = '/login'
    return NextResponse.redirect(loginUrl)
  }

  let secret: Uint8Array
  try {
    secret = new TextEncoder().encode(sessionSecret())
  } catch (error) {
    if (!(error instanceof MissingSecretError)) throw error
    return NextResponse.json({ error: 'Server is not configured: session secret missing.' }, { status: 503 })
  }

  try {
    const { payload } = await jwtVerify(token, secret)
    if (typeof payload.mustChangePassword !== 'boolean' || typeof payload.sessionVersion !== 'number') {
      throw new Error('Session renewal required')
    }
    const passwordChangePath = pathname === '/change-password' || pathname === '/api/auth/change-password'
    if (payload.mustChangePassword && !passwordChangePath && pathname !== '/api/auth/me') {
      if (pathname.startsWith('/api/')) {
        return NextResponse.json(
          { error: 'Change your initial password before continuing.', code: 'PASSWORD_CHANGE_REQUIRED' },
          { status: 403 }
        )
      }
      const changeUrl = request.nextUrl.clone()
      changeUrl.pathname = '/change-password'
      return NextResponse.redirect(changeUrl)
    }
    return NextResponse.next()
  } catch {
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = '/login'
    const response = NextResponse.redirect(loginUrl)
    response.cookies.delete('vyncicd_session')
    return response
  }
}

export const config = {
  // Node.js runtime: the middleware shares the server process (and its HA role) instead of the edge sandbox.
  runtime: 'nodejs',
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|favicon-circle\\.png|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
