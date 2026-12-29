import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { listUsers } from '@/lib/user-store'
import { createTeam, loadTeams, validateTeamInput } from '@/lib/team-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

// GET /api/teams — all teams (any signed-in user; used to show ownership and approvers)
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json(loadTeams())
}

// POST /api/teams — admin only
export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid team JSON.' }, { status: 400 }) }
  const teams = loadTeams()
  const parsed = validateTeamInput(body, teams, new Set(listUsers().map(u => u.id)))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: parsed.status })
  try {
    const team = createTeam(parsed.value)
    recordAuditBestEffort(auth.id, 'team.create', 'succeeded', `team=${team.id};members=${team.members.length}`, req)
    return NextResponse.json(team, { status: 201 })
  } catch {
    recordAuditBestEffort(auth.id, 'team.create', 'failed', 'reason=storage_error', req)
    return NextResponse.json({ error: 'Team could not be saved.' }, { status: 500 })
  }
}
