import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { loadTemplates, saveTemplates, setTemplateDeprecation } from '@/lib/template-store'
import { loadTeamRefs } from '@/lib/team-store'
import { templateEditProblem } from '@/lib/access'

// GET /api/templates/:id — one template with all versions (id or name).
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const template = loadTemplates().find(t => t.id === id || t.name === id)
  if (!template) return NextResponse.json({ error: 'Template not found.' }, { status: 404 })
  return NextResponse.json(template)
}

// PATCH /api/templates/:id — deprecate or restore a template or one version: { deprecated, version?, message? }.
// Published bodies and inputs are immutable; publish a new version instead.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'template.deprecate', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  let body: unknown
  try { body = await req.json() } catch {
    recordAuditBestEffort(auth.id, 'template.deprecate', 'failed', `template=${id};reason=invalid_json`, req)
    return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 })
  }
  const templates = loadTemplates()
  const template = templates.find(t => t.id === id || t.name === id)
  if (!template) {
    recordAuditBestEffort(auth.id, 'template.deprecate', 'failed', `template=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'Template not found.' }, { status: 404 })
  }
  const problem = templateEditProblem(auth, template, loadTeamRefs())
  if (problem) {
    recordAuditBestEffort(auth.id, 'template.deprecate', 'denied', `template=${template.name};reason=not_owner`, req)
    return NextResponse.json({ error: problem }, { status: 403 })
  }
  const result = setTemplateDeprecation(template, body)
  if (!result.ok) {
    recordAuditBestEffort(auth.id, 'template.deprecate', 'failed', `template=${template.name};reason=invalid`, req)
    return NextResponse.json({ error: result.error }, { status: result.status })
  }
  saveTemplates(templates)
  const b = body as { deprecated: boolean; version?: string }
  recordAuditBestEffort(auth.id, 'template.deprecate', 'succeeded',
    `template=${template.name};version=${b.version ?? '*'};deprecated=${b.deprecated}`, req)
  return NextResponse.json(result.template)
}
