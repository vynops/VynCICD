import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadClusters, saveClusters } from '@/lib/data-store'
import { environmentsUsingCluster, publicCluster, verifyCluster } from '@/lib/clusters'
import { recordAuditBestEffort } from '@/lib/audit-store'

type Params = { params: Promise<{ id: string }> }

// POST re-runs the connection check and stores the result.
export async function POST(req: NextRequest, { params }: Params) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const clusters = loadClusters()
  const idx = clusters.findIndex(c => c.id === id)
  if (idx === -1) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const check = await verifyCluster(clusters[idx])
  clusters[idx] = { ...clusters[idx], lastCheck: check, updatedAt: new Date().toISOString() }
  saveClusters(clusters)
  recordAuditBestEffort(auth.id, 'cluster.test', check.ok ? 'succeeded' : 'failed', `cluster=${clusters[idx].name}`, req)
  return NextResponse.json(publicCluster(clusters[idx]))
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  let body: { kubeconfigPath?: unknown; context?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid cluster JSON.' }, { status: 400 }) }
  const clusters = loadClusters()
  const idx = clusters.findIndex(c => c.id === id)
  if (idx === -1) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const kubeconfigPath = typeof body.kubeconfigPath === 'string' ? body.kubeconfigPath.trim() : clusters[idx].kubeconfigPath
  const context = typeof body.context === 'string' ? (body.context.trim() || undefined) : clusters[idx].context
  const check = await verifyCluster({ kubeconfigPath, context })
  if (!check.ok) {
    recordAuditBestEffort(auth.id, 'cluster.update', 'denied', `cluster=${clusters[idx].name};reason=check_failed`, req)
    return NextResponse.json({ error: `Cluster check failed: ${check.errors.join(' ')}`, check }, { status: 400 })
  }
  clusters[idx] = { ...clusters[idx], kubeconfigPath, context, lastCheck: check, updatedAt: new Date().toISOString() }
  saveClusters(clusters)
  recordAuditBestEffort(auth.id, 'cluster.update', 'succeeded', `cluster=${clusters[idx].name}`, req)
  return NextResponse.json(publicCluster(clusters[idx]))
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const clusters = loadClusters()
  const cluster = clusters.find(c => c.id === id)
  if (!cluster) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const users = environmentsUsingCluster(cluster.name)
  if (users.length) {
    return NextResponse.json({
      error: `Cluster "${cluster.name}" is used by environment(s): ${users.map(e => e.name).join(', ')}. Reassign them first.`,
    }, { status: 409 })
  }
  saveClusters(clusters.filter(c => c.id !== id))
  recordAuditBestEffort(auth.id, 'cluster.delete', 'succeeded', `cluster=${cluster.name}`, req)
  return NextResponse.json({ ok: true })
}
