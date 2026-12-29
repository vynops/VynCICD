import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, saveEnvironments } from '@/lib/data-store'
import { pipelinesUsingEnvironment, validateEnvironment } from '@/lib/clusters'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { parseEnvironmentTeams } from '@/lib/access'
import { loadTeams } from '@/lib/team-store'
import { deleteScopeSecrets, listSecrets } from '@/lib/vault-store'
import { applyEnvironmentSupplyChain, parseEnvironmentSupplyChain } from '@/lib/supply-chain'

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid environment JSON.' }, { status: 400 }) }
  const envs = loadEnvironments()
  const idx = envs.findIndex(e => e.id === id)
  if (idx === -1) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const result = validateEnvironment(body, envs, undefined, id)
  if ('error' in result) {
    recordAuditBestEffort(auth.id, 'environment.update', 'denied', `environment=${envs[idx].name};reason=${result.status}`, req)
    return NextResponse.json({ error: result.error }, { status: result.status })
  }
  const teams = parseEnvironmentTeams(body, () => new Set(loadTeams().map(t => t.id)))
  if ('error' in teams) return NextResponse.json({ error: teams.error }, { status: 400 })
  const supply = parseEnvironmentSupplyChain(body)
  if ('error' in supply) return NextResponse.json({ error: supply.error }, { status: 400 })
  const current = envs[idx]
  if (result.value.name !== current.name) {
    const users = pipelinesUsingEnvironment(current.name)
    if (users.length) {
      return NextResponse.json({
        error: `Environment "${current.name}" is used by pipeline(s): ${users.map(p => p.name).join(', ')}. It cannot be renamed.`,
      }, { status: 409 })
    }
    if (listSecrets('environment', current.name).length) {
      return NextResponse.json({
        error: `Environment "${current.name}" has secrets. Delete them before renaming the environment.`,
      }, { status: 409 })
    }
  }
  const { k8sNamespace: _legacyNamespace, promotesTo: _previousPromotion, ...rest } = current
  void _legacyNamespace
  void _previousPromotion
  envs[idx] = { ...rest, ...result.value }
  if (result.value.name !== current.name) {
    for (const e of envs) if (e.promotesTo === current.name) e.promotesTo = result.value.name
  }
  for (const [field, value] of Object.entries(teams.value) as [keyof typeof teams.value, string[] | undefined][]) {
    if (value === undefined) delete envs[idx][field]
    else envs[idx][field] = value
  }
  envs[idx] = applyEnvironmentSupplyChain(envs[idx], supply.value)
  saveEnvironments(envs)
  recordAuditBestEffort(auth.id, 'environment.update', 'succeeded', `environment=${envs[idx].name};cluster=${envs[idx].clusterName}${envs[idx].requireSignedImages ? ';requireSignedImages' : ''}${envs[idx].requireProvenance ? ';requireProvenance' : ''}`, req)
  return NextResponse.json(envs[idx])
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const envs = loadEnvironments()
  const env = envs.find(e => e.id === id)
  if (!env) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const users = pipelinesUsingEnvironment(env.name)
  if (users.length) {
    return NextResponse.json({
      error: `Environment "${env.name}" is used by pipeline(s): ${users.map(p => p.name).join(', ')}. Change those pipelines first.`,
    }, { status: 409 })
  }
  saveEnvironments(envs.filter(e => e.id !== id).map(e => {
    if (e.promotesTo !== env.name) return e
    const { promotesTo: _removed, ...rest } = e
    void _removed
    return rest
  }))
  try { deleteScopeSecrets('environment', env.name) } catch (error) { console.error('[secrets] environment cleanup failed', error) }
  recordAuditBestEffort(auth.id, 'environment.delete', 'succeeded', `environment=${env.name}`, req)
  return NextResponse.json({ ok: true })
}
