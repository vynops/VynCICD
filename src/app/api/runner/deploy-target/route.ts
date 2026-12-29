import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { resolveDeployTarget } from '@/lib/clusters'
import { loadPolicyConfig } from '@/lib/policy-store'

// Runner-only: resolve a deploy stage's environment to the registered cluster at execution time.
export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const target = resolveDeployTarget(req.nextUrl.searchParams.get('environment') ?? undefined)
  if (!target.ok) return NextResponse.json({ ok: false, reason: target.reason })
  const { environment, cluster } = target
  // Policies that require signatures/provenance also make the runner verify them cryptographically.
  const policy = loadPolicyConfig().environments[environment.name]
  return NextResponse.json({
    ok: true,
    environment: environment.name,
    cluster: cluster.name,
    kubeconfigPath: cluster.kubeconfigPath,
    context: cluster.context ?? cluster.lastCheck?.context,
    url: environment.url ?? '',
    variables: environment.variables ?? {},
    supplyChain: {
      requireSignedImages: environment.requireSignedImages === true || policy?.requireSignedImages === true,
      requireProvenance: environment.requireProvenance === true || policy?.requireProvenance === true,
      publicKey: environment.cosignPublicKey ?? '',
    },
  })
}
