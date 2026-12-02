import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { findUserById, updateUser, deleteUser } from '@/lib/user-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'user.update', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  let body: unknown
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid user JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid user details.' }, { status: 400 })
  }
  if ('superAdmin' in body) {
    recordAuditBestEffort(auth.id, 'user.update', 'denied', `target=${id};reason=super_admin_assignment_forbidden`, req)
    return NextResponse.json({ error: 'Super-admin designation requires a server operator.' }, { status: 403 })
  }
  const updates: Parameters<typeof updateUser>[1] = {}
  if ('name' in body) {
    if (typeof body.name !== 'string') return NextResponse.json({ error: 'Invalid name.' }, { status: 400 })
    updates.name = body.name
  }
  if ('role' in body) {
    if (body.role !== 'admin' && body.role !== 'editor' && body.role !== 'viewer') {
      return NextResponse.json({ error: 'Invalid role.' }, { status: 400 })
    }
    updates.role = body.role
  }
  if ('password' in body) {
    if (typeof body.password !== 'string') return NextResponse.json({ error: 'Invalid password.' }, { status: 400 })
    updates.password = body.password
  }
  if ('active' in body) {
    if (typeof body.active !== 'boolean') return NextResponse.json({ error: 'Invalid account status.' }, { status: 400 })
    updates.active = body.active
  }
  if (id === auth.id && updates.active === false) {
    recordAuditBestEffort(auth.id, 'user.update', 'denied', `target=${id};reason=self_deactivation`, req)
    return NextResponse.json({ error: 'You cannot deactivate your own account.' }, { status: 400 })
  }
  const target = findUserById(id)
  if (!target) {
    recordAuditBestEffort(auth.id, 'user.update', 'failed', `target=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }
  if (target.superAdmin === true && id !== auth.id) {
    recordAuditBestEffort(auth.id, 'user.update', 'denied', `target=${id};reason=protected_super_admin`, req)
    return NextResponse.json({ error: 'Only the super-admin can edit their own account.' }, { status: 403 })
  }
  try {
    const user = updateUser(id, updates)
    const changes = [
      updates.role && updates.role !== target.role ? `role=${target.role}->${updates.role}` : '',
      updates.active !== undefined && updates.active !== target.active ? `active=${target.active}->${updates.active}` : '',
      updates.name ? 'name=changed' : '',
      updates.password ? 'password=reset' : '',
    ].filter(Boolean).join(',')
    recordAuditBestEffort(auth.id, 'user.update', 'succeeded', `target=${id};changes=${changes || 'none'}`, req)
    return NextResponse.json({ ...user, passwordHash: undefined, passwordSalt: undefined })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    recordAuditBestEffort(auth.id, 'user.update', 'failed', `target=${id};reason=policy_or_storage_error`, req)
    if (message === 'User not found') return NextResponse.json({ error: message }, { status: 404 })
    if (message === 'The super-admin must remain an admin' || message === 'The super-admin cannot be deactivated'
      || message === 'Cannot deactivate the last active admin') {
      return NextResponse.json({ error: message }, { status: 400 })
    }
    console.error('[users] Unable to update user', error)
    return NextResponse.json({ error: 'Unable to update user.' }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'user.delete', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  try {
    deleteUser(id)
    recordAuditBestEffort(auth.id, 'user.delete', 'succeeded', `target=${id}`, req)
    return NextResponse.json({ ok: true })
  } catch (e) {
    recordAuditBestEffort(auth.id, 'user.delete', 'failed', `target=${id};reason=policy_or_storage_error`, req)
    return NextResponse.json({ error: (e as Error).message }, { status: 400 })
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const u = findUserById(id)
  if (!u) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ ...u, passwordHash: undefined, passwordSalt: undefined })
}
