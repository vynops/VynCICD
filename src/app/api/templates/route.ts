import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { loadTemplates, publishTemplateVersion, saveTemplates } from '@/lib/template-store'
import { loadTeamRefs } from '@/lib/team-store'
import { newTemplateOwnerTeams, templateEditProblem } from '@/lib/access'

// GET /api/templates — list reusable pipeline templates (viewer).
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json(loadTemplates())
}

// POST /api/templates — create a template or publish a new immutable version (editor).
// Body: { name, version, body, inputs?, kind? (new templates), description?, changelog? }
export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'template.publish', 'denied', `http=${auth.status}`, req)
    return auth
  }
  let body: unknown
  try { body = await req.json() } catch {
    recordAuditBestEffort(auth.id, 'template.publish', 'failed', 'reason=invalid_json', req)
    return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 })
  }
  const templates = loadTemplates()
  const name = body && typeof body === 'object' && typeof (body as { name?: unknown }).name === 'string' ? (body as { name: string }).name.trim() : ''
  const existing = templates.find(t => t.name === name)
  const teams = loadTeamRefs()
  let owner: { userId: string; ownerTeams: string[] } | undefined
  if (existing) {
    const problem = templateEditProblem(auth, existing, teams)
    if (problem) {
      recordAuditBestEffort(auth.id, 'template.publish', 'denied', `template=${existing.name};reason=not_owner`, req)
      return NextResponse.json({ error: problem }, { status: 403 })
    }
  } else {
    const owners = newTemplateOwnerTeams(auth, (body as { ownerTeams?: unknown } | null)?.ownerTeams, teams)
    if (!owners.ok) {
      recordAuditBestEffort(auth.id, 'template.publish', 'failed', 'reason=invalid_owner_teams', req)
      return NextResponse.json({ error: owners.error }, { status: 400 })
    }
    owner = { userId: auth.id, ownerTeams: owners.ownerTeams }
  }
  const result = publishTemplateVersion(templates, body, auth.email || auth.id, undefined, owner)
  if (!result.ok) {
    recordAuditBestEffort(auth.id, 'template.publish', result.status === 409 ? 'denied' : 'failed', `reason=${result.status === 409 ? 'immutable_version' : 'invalid'}`, req)
    return NextResponse.json({ error: result.error }, { status: result.status })
  }
  saveTemplates(templates)
  recordAuditBestEffort(auth.id, 'template.publish', 'succeeded', `template=${result.template.name};version=${result.version?.version}`, req)
  return NextResponse.json(result.template, { status: 201 })
}
