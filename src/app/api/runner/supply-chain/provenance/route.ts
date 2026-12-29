import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadPipelines, loadRuns } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { buildProvenance, SLSA_PREDICATE_TYPE } from '@/lib/supply-chain'

// GET /api/runner/supply-chain/provenance?runId=&stage=&runner= — the SLSA v1 provenance predicate VynCICD
// vouches for (built from server-side run data, not from the runner), attached by the runner with cosign attest.
export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const q = req.nextUrl.searchParams
  const run = loadRuns().find(r => r.id === (q.get('runId') ?? ''))
  const stage = run?.stages.find(s => s.name === (q.get('stage') ?? ''))
  if (!run || !stage) return NextResponse.json({ error: 'Run or stage not found.' }, { status: 404 })
  if (stage.type !== 'build' || !stage.provenance || stage.status !== 'running') {
    return NextResponse.json({ error: 'Provenance is only issued to a running build stage with provenance enabled.' }, { status: 409 })
  }
  if (run.untrusted) return NextResponse.json({ error: 'Fork pull request runs cannot attest images.' }, { status: 409 })
  const settings = getSettings()
  const predicate = buildProvenance({
    run, stage,
    pipeline: loadPipelines().find(p => p.id === run.pipelineId),
    publicUrl: (settings.publicUrl || process.env.VYNCICD_PUBLIC_URL || '').trim(),
    runnerId: q.get('runner') ?? undefined,
  })
  return NextResponse.json({ predicateType: SLSA_PREDICATE_TYPE, predicate }, { headers: { 'Cache-Control': 'no-store' } })
}
