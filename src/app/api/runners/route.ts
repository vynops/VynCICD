import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { listRunners, removeRunner, RUNNER_ONLINE_MS } from '@/lib/runner-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

// GET /api/runners — registered runners with online state
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json({ runners: listRunners(), onlineWindowMs: RUNNER_ONLINE_MS })
}

// DELETE /api/runners?id= — forget a runner (it re-registers on its next heartbeat)
export async function DELETE(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const id = req.nextUrl.searchParams.get('id') ?? ''
  if (!removeRunner(id)) return NextResponse.json({ error: 'Runner not found.' }, { status: 404 })
  recordAuditBestEffort(auth.id, 'runner.remove', 'succeeded', `runner=${id}`, req)
  return new NextResponse(null, { status: 204 })
}
