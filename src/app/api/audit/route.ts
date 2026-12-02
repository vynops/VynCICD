import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { matchesAudit, readAudit } from '@/lib/audit-store'
import { listUsers } from '@/lib/user-store'
import { updaterStatus } from '@/lib/updater-server'
import type { AuditEvent } from '@/lib/updater-types'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  try {
    const requestedLimit = Number(req.nextUrl.searchParams.get('limit') ?? 500)
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 1000) {
      return NextResponse.json({ error: 'limit must be an integer from 1 to 1000.' }, { status: 400 })
    }
    const query = req.nextUrl.searchParams.get('q') ?? ''
    if (query.length > 200) return NextResponse.json({ error: 'q must be 200 characters or fewer.' }, { status: 400 })
    const actorNames = new Map(listUsers().map(user => [user.id, user.name ? `${user.name} <${user.email}>` : user.email]))
    const events = readAudit(requestedLimit, query, actorNames)
    let updaterAuditError: string | null = null
    try {
      events.push(...updaterStatus().audit.map((event: AuditEvent) => ({ ...event, actorName: actorNames.get(event.actor) ?? event.actor })))
    } catch (error) {
      console.error('[audit] Updater audit could not be read', error)
      updaterAuditError = 'Updater audit is unavailable; this history is incomplete.'
    }
    const filtered = events.filter(event => matchesAudit(event, query))
    filtered.sort((a, b) => b.at.localeCompare(a.at))
    return NextResponse.json({ events: filtered.slice(0, requestedLimit), updaterAuditError }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[audit] Unable to read audit history', error)
    return NextResponse.json({ error: 'Audit history could not be read.' }, { status: 503 })
  }
}
