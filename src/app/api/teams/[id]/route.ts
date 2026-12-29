import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { listUsers } from '@/lib/user-store'
import { deleteTeam, loadTeams, updateTeam, validateTeamInput } from '@/lib/team-store'
import { loadEnvironments, loadPipelines } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

// PATCH /api/teams/[id] — admin only; replaces name, description, members and IdP group
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid team JSON.' }, { status: 400 }) }
  const teams = loadTeams()
  if (!teams.some(t => t.id === id)) return NextResponse.json({ error: 'Team not found.' }, { status: 404 })
  const parsed = validateTeamInput(body, teams, new Set(listUsers().map(u => u.id)), id)
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: parsed.status })
  const team = updateTeam(id, parsed.value)
  if (!team) return NextResponse.json({ error: 'Team not found.' }, { status: 404 })
  recordAuditBestEffort(auth.id, 'team.update', 'succeeded', `team=${id};members=${team.members.length}`, req)
  return NextResponse.json(team)
}

// DELETE /api/teams/[id] — admin only; refused while pipelines or environments still reference the team
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const pipelines = loadPipelines().filter(p => p.ownerTeams?.includes(id)).map(p => `pipeline "${p.name}"`)
  const envs = loadEnvironments()
    .filter(e => e.approverTeams?.includes(id) || e.deployTeams?.includes(id))
    .map(e => `environment "${e.name}"`)
  const refs = [...pipelines, ...envs]
  if (refs.length) {
    return NextResponse.json({ error: `Team is still used by ${refs.slice(0, 5).join(', ')}${refs.length > 5 ? ` and ${refs.length - 5} more` : ''}. Remove it there first.` }, { status: 409 })
  }
  if (!deleteTeam(id)) return NextResponse.json({ error: 'Team not found.' }, { status: 404 })
  recordAuditBestEffort(auth.id, 'team.delete', 'succeeded', `team=${id}`, req)
  return NextResponse.json({ ok: true })
}
