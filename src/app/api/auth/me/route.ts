import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { findUserById, isDesignatedSuperAdmin } from '@/lib/user-store'
import { loadTeamRefs } from '@/lib/team-store'
import { isTeamMember } from '@/lib/access'

export async function GET() {
  const session = await getSession()
  if (!session) return NextResponse.json(null, { status: 401 })
  let teamIds: string[] = []
  try {
    teamIds = loadTeamRefs().filter(t => isTeamMember(session, [t.id], [t])).map(t => t.id)
  } catch { /* team storage unavailable: report no memberships */ }
  return NextResponse.json({
    id: session.id, email: session.email, name: session.name, role: session.role,
    mustChangePassword: session.mustChangePassword,
    superAdmin: isDesignatedSuperAdmin(session.id),
    authProvider: findUserById(session.id)?.authProvider ?? 'local',
    teamIds,
  })
}
