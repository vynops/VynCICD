import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { deleteSecret, getSecret } from '@/lib/vault-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const existing = getSecret(id)
  const auth = await requireRole(req, existing?.scope === 'environment' ? 'admin' : 'editor')
  if (auth instanceof NextResponse) return auth
  if (!existing) return NextResponse.json({ error: 'Secret not found.' }, { status: 404 })
  deleteSecret(id)
  recordAuditBestEffort(auth.id, 'secret.delete', 'succeeded',
    `scope=${existing.scope};scopeId=${existing.scopeId};name=${existing.name}`, req)
  return NextResponse.json({ ok: true })
}
