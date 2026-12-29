import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, loadPipelines } from '@/lib/data-store'
import { listSecrets, upsertSecret, validateSecretInput, type SecretScope } from '@/lib/vault-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

/** Pipeline secrets need editor rights; environment secrets need admin rights. */
function secretRole(scope: SecretScope): 'editor' | 'admin' {
  return scope === 'environment' ? 'admin' : 'editor'
}

function scopeExists(scope: SecretScope, scopeId: string): boolean {
  return scope === 'pipeline'
    ? loadPipelines().some(p => p.id === scopeId)
    : loadEnvironments().some(e => e.name === scopeId)
}

// GET /api/vault?scope=pipeline&scopeId=... — secret names and metadata only, never values
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) return auth
  const scope = req.nextUrl.searchParams.get('scope')
  const scopeId = req.nextUrl.searchParams.get('scopeId') ?? undefined
  if (scope && scope !== 'pipeline' && scope !== 'environment') {
    return NextResponse.json({ error: 'scope must be "pipeline" or "environment".' }, { status: 400 })
  }
  try {
    return NextResponse.json(listSecrets((scope ?? undefined) as SecretScope | undefined, scopeId))
  } catch (error) {
    console.error('[secrets] list failed', error)
    return NextResponse.json({ error: 'Secrets storage could not be read.' }, { status: 500 })
  }
}

// POST /api/vault — create or replace a secret value (write-only)
export async function POST(req: NextRequest) {
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid secret JSON.' }, { status: 400 }) }
  const parsed = validateSecretInput(body)
  const scope = (body as { scope?: unknown })?.scope === 'environment' ? 'environment' : 'pipeline'
  const auth = await requireRole(req, secretRole(scope))
  if (auth instanceof NextResponse) return auth
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const { value } = parsed
  if (!scopeExists(value.scope, value.scopeId)) {
    return NextResponse.json({ error: `${value.scope === 'pipeline' ? 'Pipeline' : 'Environment'} "${value.scopeId}" does not exist.` }, { status: 404 })
  }
  try {
    const { secret, created } = upsertSecret(value, auth.email)
    recordAuditBestEffort(auth.id, created ? 'secret.create' : 'secret.update', 'succeeded',
      `scope=${secret.scope};scopeId=${secret.scopeId};name=${secret.name}`, req)
    return NextResponse.json(secret, { status: created ? 201 : 200 })
  } catch (error) {
    console.error('[secrets] save failed', error)
    return NextResponse.json({ error: 'Secret could not be saved.' }, { status: 500 })
  }
}
