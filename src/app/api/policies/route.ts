import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { loadPolicyConfig, savePolicyConfig } from '@/lib/policy-store'
import { validatePolicyConfig } from '@/lib/policy'

// GET /api/policies — deploy policies (built-in rules per environment + optional OPA). Viewer.
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json({ ...loadPolicyConfig(), opaTokenConfigured: !!process.env.VYNCICD_OPA_TOKEN })
}

// PUT /api/policies — replace the policy configuration. Admin; audited.
export async function PUT(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid policy JSON.' }, { status: 400 }) }
  const parsed = validatePolicyConfig(body)
  if ('error' in parsed) {
    recordAuditBestEffort(auth.id, 'policy.update', 'denied', `reason=${parsed.error.slice(0, 200)}`, req)
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }
  const config = { ...parsed.value, updatedAt: new Date().toISOString(), updatedBy: auth.email || auth.id }
  savePolicyConfig(config)
  recordAuditBestEffort(auth.id, 'policy.update', 'succeeded',
    `environments=${Object.keys(config.environments).join(',') || 'none'};opa=${config.opa ? config.opa.url : 'off'}`, req)
  return NextResponse.json(config)
}
