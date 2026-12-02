import { NextRequest, NextResponse } from 'next/server'
import { requireRole, requireSuperAdmin } from '@/lib/auth'
import { updaterStatus, loadConfig, checkRelease, approve } from '@/lib/updater-server'
import { recordAuditBestEffort } from '@/lib/audit-store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isSameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get('origin')
  const host = req.headers.get('host')
  const protocol = (req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol.slice(0, -1)).trim().toLowerCase()
  if (!origin || !host || (protocol !== 'http' && protocol !== 'https')) return false
  try {
    const expected = new URL(`${protocol}://${host}`)
    return !expected.username && !expected.password && expected.pathname === '/'
      && !expected.search && !expected.hash && expected.origin === origin
  } catch {
    return false
  }
}

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  try {
    return NextResponse.json(updaterStatus(), { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[updater] Status failed', error)
    return NextResponse.json({ error: 'Updater status is unknown: configuration or durable state could not be read.' }, { status: 503 })
  }
}

export async function POST(req: NextRequest) {
  let auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'updater.action', 'denied', `http=${auth.status}`, req)
    return auth
  }
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: 'Same-origin updater requests are required.' }, { status: 403 })
  }
  let body: unknown
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid updater JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || !('action' in body)) {
    return NextResponse.json({ error: 'Updater action is required.' }, { status: 400 })
  }
  if (body.action === 'verify' || body.action === 'approve') {
    const privileged = await requireSuperAdmin(req)
    if (privileged instanceof NextResponse) {
      recordAuditBestEffort(auth.id, body.action === 'verify' ? 'release.verify' : 'installation.approve',
        'denied', 'reason=super_admin_required', req)
      return privileged
    }
    auth = privileged
  }
  try {
    const config = loadConfig()
    if (body.action === 'check' || body.action === 'verify') {
      return NextResponse.json(await checkRelease(config, auth.id, body.action === 'verify'))
    }
    if (body.action === 'approve' && 'id' in body && typeof body.id === 'string'
      && 'confirmation' in body && typeof body.confirmation === 'string') {
      return NextResponse.json(approve(config, { id: auth.id, sessionVersion: auth.sessionVersion }, body.id, body.confirmation))
    }
    return NextResponse.json({ error: 'Invalid updater action or approval.' }, { status: 400 })
  } catch (error) {
    console.error('[updater] Operation rejected', error)
    return NextResponse.json({
      error: error instanceof Error ? error.message : 'Updater operation failed; operator review is required.',
    }, { status: 409 })
  }
}
