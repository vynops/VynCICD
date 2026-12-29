import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { rollbackDeployment } from '@/lib/promotion'

/**
 * Roll an environment back by redeploying the previous healthy deployment's image and definition.
 * The redeploy is a normal run (gated like any deploy); this deployment is marked rolled_back when it succeeds.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'deployment.rollback', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  const body = await req.json().catch(() => ({})) as { reason?: unknown }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : undefined
  const result = rollbackDeployment(id, auth, reason || undefined)
  if (!result.ok) {
    recordAuditBestEffort(auth.id, 'deployment.rollback', 'failed', `deployment=${id};reason=${result.reason}`, req)
    return NextResponse.json({ error: result.error, reason: result.reason }, { status: result.status })
  }
  const { run } = result
  recordAuditBestEffort(auth.id, 'deployment.rollback', 'succeeded',
    `deployment=${id};restore=${result.source.id};environment=${result.environment};run=${run.id};status=${run.status}`, req)
  return NextResponse.json({ ok: true, runId: run.id, status: run.status, restores: result.source.id }, { status: 201 })
}
