import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { listUsers, createUser } from '@/lib/user-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json(listUsers().map(u => ({ ...u, passwordHash: undefined, passwordSalt: undefined })))
}

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'user.create', 'denied', `http=${auth.status}`, req)
    return auth
  }
  let body: unknown
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid user JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid user details.' }, { status: 400 })
  }
  if ('superAdmin' in body) {
    recordAuditBestEffort(auth.id, 'user.create', 'denied', 'reason=super_admin_assignment_forbidden', req)
    return NextResponse.json({ error: 'Super-admin designation requires a server operator.' }, { status: 403 })
  }
  if (!('email' in body) || typeof body.email !== 'string' || !body.email
    || !('name' in body) || typeof body.name !== 'string' || !body.name
    || !('password' in body) || typeof body.password !== 'string' || !body.password
    || !('role' in body) || (body.role !== 'admin' && body.role !== 'editor' && body.role !== 'viewer')) {
    return NextResponse.json({ error: 'All fields and a valid role are required.' }, { status: 400 })
  }
  try {
    const user = createUser({ email: body.email, name: body.name, role: body.role, password: body.password })
    recordAuditBestEffort(auth.id, 'user.create', 'succeeded', `target=${user.id};role=${user.role}`, req)
    return NextResponse.json({ ...user, passwordHash: undefined, passwordSalt: undefined }, { status: 201 })
  } catch (e) {
    recordAuditBestEffort(auth.id, 'user.create', 'failed', 'reason=validation_or_storage_error', req)
    return NextResponse.json({ error: (e as Error).message }, { status: 400 })
  }
}
