import { NextRequest, NextResponse } from 'next/server'
import { resolveDeployTarget } from '@/lib/clusters'

const RUNNER_SECRET = process.env.RUNNER_SECRET ?? process.env.VYNCICD_SECRET ?? ''

// Runner-only: resolve a deploy stage's environment to the registered cluster at execution time.
export async function GET(req: NextRequest) {
  const token = req.headers.get('x-runner-token') ?? ''
  if (!RUNNER_SECRET || token !== RUNNER_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const target = resolveDeployTarget(req.nextUrl.searchParams.get('environment') ?? undefined)
  if (!target.ok) return NextResponse.json({ ok: false, reason: target.reason })
  const { environment, cluster } = target
  return NextResponse.json({
    ok: true,
    environment: environment.name,
    cluster: cluster.name,
    kubeconfigPath: cluster.kubeconfigPath,
    context: cluster.context ?? cluster.lastCheck?.context,
    url: environment.url ?? '',
    variables: environment.variables ?? {},
  })
}
