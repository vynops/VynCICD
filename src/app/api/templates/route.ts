import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { loadTemplates, publishTemplateVersion, saveTemplates } from '@/lib/template-store'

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
  const result = publishTemplateVersion(templates, body, auth.email || auth.id)
  if (!result.ok) {
    recordAuditBestEffort(auth.id, 'template.publish', result.status === 409 ? 'denied' : 'failed', `reason=${result.status === 409 ? 'immutable_version' : 'invalid'}`, req)
    return NextResponse.json({ error: result.error }, { status: result.status })
  }
  saveTemplates(templates)
  recordAuditBestEffort(auth.id, 'template.publish', 'succeeded', `template=${result.template.name};version=${result.version?.version}`, req)
  return NextResponse.json(result.template, { status: 201 })
}
