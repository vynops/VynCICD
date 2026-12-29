import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadRuns } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { loadSupplyChainRecords, upsertSupplyChainRecords } from '@/lib/supply-chain-store'
import { deployImageDigests, digestFacts, validateRecordReports } from '@/lib/supply-chain'

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

function findStage(req: NextRequest) {
  const q = req.nextUrl.searchParams
  const run = loadRuns().find(r => r.id === (q.get('runId') ?? ''))
  const stage = run?.stages.find(s => s.name === (q.get('stage') ?? ''))
  return { run, stage }
}

// GET /api/runner/supply-chain?runId=&stage= — image digests a deploy stage will apply (verify before deploy).
export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return unauthorized()
  const { run, stage } = findStage(req)
  if (!run || !stage) return NextResponse.json({ error: 'Run or stage not found.' }, { status: 404 })
  const records = loadSupplyChainRecords()
  const images = deployImageDigests(run, stage, records)
  return NextResponse.json({ images, facts: images.map(ref => digestFacts(records, ref)) }, { headers: { 'Cache-Control': 'no-store' } })
}

// POST /api/runner/supply-chain?runId=&stage= — record SBOM/signature/provenance per built image digest.
export async function POST(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return unauthorized()
  const { run, stage } = findStage(req)
  if (!run || !stage) return NextResponse.json({ error: 'Run or stage not found.' }, { status: 404 })
  if (stage.type !== 'build' || stage.status !== 'running') {
    return NextResponse.json({ error: 'Supply-chain records are only accepted from a running build stage.' }, { status: 409 })
  }
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }) }
  const parsed = validateRecordReports(body, run.untrusted === true)
  if ('error' in parsed) {
    recordAuditBestEffort('runner', 'supply_chain.record', 'denied', `run=${run.id};stage=${stage.name};reason=${parsed.error}`, req)
    return NextResponse.json({ error: parsed.error }, { status: 400 })
  }
  if ((parsed.value.some(r => r.signed) && !stage.sign) || (parsed.value.some(r => r.provenance) && !stage.provenance)) {
    return NextResponse.json({ error: 'The stage does not enable signing/provenance.' }, { status: 400 })
  }
  const records = upsertSupplyChainRecords(run, stage.name, parsed.value)
  recordAuditBestEffort('runner', 'supply_chain.record', 'succeeded',
    `run=${run.id};stage=${stage.name};images=${records.map(r => `${r.image}${r.signed ? ' signed' : ''}${r.provenance ? ' provenance' : ''}${r.sbom ? ' sbom' : ''}`).join(',').slice(0, 1500)}`, req)
  return NextResponse.json({ records }, { status: 201 })
}
