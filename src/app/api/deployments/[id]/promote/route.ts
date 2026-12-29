import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { promoteDeployment } from '@/lib/promotion'

/** Promote a healthy deployment's exact image (digest) to the next environment, through the normal approval gates. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'deployment.promote', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  const body = await req.json().catch(() => ({})) as { environment?: unknown }
  if (body.environment !== undefined && typeof body.environment !== 'string') {
    recordAuditBestEffort(auth.id, 'deployment.promote', 'failed', `deployment=${id};reason=invalid_body`, req)
    return NextResponse.json({ error: 'environment must be a string' }, { status: 400 })
  }
  const result = promoteDeployment(id, body.environment, auth)
  if (!result.ok) {
    recordAuditBestEffort(auth.id, 'deployment.promote', 'failed', `deployment=${id};reason=${result.reason}`, req)
    return NextResponse.json({ error: result.error, reason: result.reason }, { status: result.status })
  }
  const { run } = result
  recordAuditBestEffort(auth.id, 'deployment.promote', 'succeeded',
    `deployment=${id};from=${result.source.environment};to=${result.environment};run=${run.id};status=${run.status};image=${run.promotion?.imageDigests[0] ?? run.promotion?.images[0] ?? 'unknown'}`, req)
  return NextResponse.json({ ok: true, runId: run.id, status: run.status, environment: result.environment }, { status: 201 })
}
