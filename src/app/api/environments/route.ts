import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, saveEnvironments, loadClusters } from '@/lib/data-store'
import type { Environment } from '@/lib/data-store'
import { resolveDeployTarget, validateEnvironment } from '@/lib/clusters'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { parseEnvironmentTeams } from '@/lib/access'
import { loadTeams } from '@/lib/team-store'
import { applyEnvironmentSupplyChain, parseEnvironmentSupplyChain } from '@/lib/supply-chain'
import crypto from 'crypto'

function dropUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const name = req.nextUrl.searchParams.get('name')
  const envs = loadEnvironments()
  const clusters = loadClusters()
  const withStatus = envs.map(e => {
    const target = resolveDeployTarget(e.name, envs, clusters)
    return { ...e, deployReady: target.ok, deployProblem: target.ok ? undefined : target.reason }
  })
  return NextResponse.json(name ? withStatus.filter(e => e.name === name) : withStatus)
}

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) return auth
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid environment JSON.' }, { status: 400 }) }
  const envs = loadEnvironments()
  const result = validateEnvironment(body, envs)
  if ('error' in result) {
    recordAuditBestEffort(auth.id, 'environment.create', 'denied', `reason=${result.status}`, req)
    return NextResponse.json({ error: result.error }, { status: result.status })
  }
  const teams = parseEnvironmentTeams(body, () => new Set(loadTeams().map(t => t.id)))
  if ('error' in teams) return NextResponse.json({ error: teams.error }, { status: 400 })
  const supply = parseEnvironmentSupplyChain(body)
  if ('error' in supply) return NextResponse.json({ error: supply.error }, { status: 400 })
  const env: Environment = applyEnvironmentSupplyChain({ ...result.value, ...dropUndefined(teams.value), id: crypto.randomUUID(), variables: {}, createdAt: new Date().toISOString() }, supply.value)
  envs.push(env)
  saveEnvironments(envs)
  recordAuditBestEffort(auth.id, 'environment.create', 'succeeded', `environment=${env.name};cluster=${env.clusterName}`, req)
  return NextResponse.json(env, { status: 201 })
}
