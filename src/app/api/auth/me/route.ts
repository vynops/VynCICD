import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { isDesignatedSuperAdmin } from '@/lib/user-store'

export async function GET() {
  const session = await getSession()
  if (!session) return NextResponse.json(null, { status: 401 })
  return NextResponse.json({
    id: session.id, email: session.email, name: session.name, role: session.role,
    mustChangePassword: session.mustChangePassword,
    superAdmin: isDesignatedSuperAdmin(session.id),
  })
}
