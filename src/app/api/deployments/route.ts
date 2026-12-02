import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadDeployments, addDeployment } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

const RUNNER_SECRET = process.env.RUNNER_SECRET ?? process.env.VYNCICD_SECRET ?? ''
function authRunner(req: NextRequest): boolean {
  const token = req.headers.get('x-runner-token') ?? ''
  return Boolean(RUNNER_SECRET) && token === RUNNER_SECRET
}

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const limit = Number(req.nextUrl.searchParams.get('limit') ?? '100')
  const env = req.nextUrl.searchParams.get('environment')
  const deploymentId = req.nextUrl.searchParams.get('deploymentId')
  const from = req.nextUrl.searchParams.get('from')
  let deps = loadDeployments()
  if (from) {
    const fromTime = Date.parse(from)
    if (!Number.isFinite(fromTime)) return NextResponse.json({ error: 'from must be a valid ISO datetime' }, { status: 400 })
    deps = deps.filter(d => {
      const deployedAt = Date.parse(d.deployedAt)
      return Number.isFinite(deployedAt) && deployedAt >= fromTime
    })
  }
  if (deploymentId) deps = deps.filter(d => d.id === deploymentId)
  if (env) deps = deps.filter(d => d.environment === env)
  return NextResponse.json(deps.slice(0, limit))
}

export async function POST(req: NextRequest) {
  let actor = 'runner'
  if (!authRunner(req)) {
    const auth = await requireRole(req, 'admin')
    if (auth instanceof NextResponse) {
      recordAuditBestEffort('anonymous', 'deployment.record', 'denied', `http=${auth.status}`, req)
      return auth
    }
    actor = auth.id
  }
  const body = await req.json()
  const dep = addDeployment(body)
  recordAuditBestEffort(actor, 'deployment.record', 'succeeded',
    `deployment=${dep.id};run=${dep.runId ?? 'unknown'};environment=${dep.environment ?? 'unknown'};status=${dep.status ?? 'unknown'}`, req)
  return NextResponse.json(dep, { status: 201 })
}
