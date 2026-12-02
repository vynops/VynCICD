import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'deployment.rollback', 'denied', `http=${auth.status}`, req)
    return auth
  }
  recordAuditBestEffort(auth.id, 'deployment.rollback', 'failed', 'reason=not_configured', req)
  return NextResponse.json({ error: 'Rollback execution is not configured; no rollback was performed.' }, { status: 501 })
}
