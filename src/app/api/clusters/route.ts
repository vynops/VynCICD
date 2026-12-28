import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { requireRole } from '@/lib/auth'
import { loadClusters, saveClusters, type Cluster } from '@/lib/data-store'
import { NAME_RE, publicCluster, verifyCluster } from '@/lib/clusters'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json(loadClusters().map(publicCluster))
}

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  let body: { name?: unknown; kubeconfigPath?: unknown; context?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid cluster JSON.' }, { status: 400 }) }

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const kubeconfigPath = typeof body.kubeconfigPath === 'string' ? body.kubeconfigPath.trim() : ''
  const context = typeof body.context === 'string' && body.context.trim() ? body.context.trim() : undefined
  if (!NAME_RE.test(name)) {
    return NextResponse.json({ error: 'Cluster name must be lowercase letters, digits and dashes (e.g. k3d-cicd).' }, { status: 400 })
  }
  const clusters = loadClusters()
  if (clusters.some(c => c.name === name)) {
    return NextResponse.json({ error: `Cluster "${name}" is already registered.` }, { status: 409 })
  }

  const check = await verifyCluster({ kubeconfigPath, context })
  if (!check.ok) {
    recordAuditBestEffort(auth.id, 'cluster.create', 'denied', `cluster=${name};reason=check_failed`, req)
    return NextResponse.json({ error: `Cluster check failed: ${check.errors.join(' ')}`, check }, { status: 400 })
  }

  const now = new Date().toISOString()
  const cluster: Cluster = { id: crypto.randomUUID(), name, kubeconfigPath, context, lastCheck: check, createdAt: now, updatedAt: now }
  saveClusters([...clusters, cluster])
  recordAuditBestEffort(auth.id, 'cluster.create', 'succeeded', `cluster=${name}`, req)
  return NextResponse.json(publicCluster(cluster), { status: 201 })
}
