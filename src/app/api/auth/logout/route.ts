import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest, sessionCookieName } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  recordAuditBestEffort(session?.id ?? 'anonymous', 'auth.logout', 'succeeded', '', req)
  const res = NextResponse.json({ ok: true })
  res.cookies.set(sessionCookieName(), '', { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 0 })
  return res
}
