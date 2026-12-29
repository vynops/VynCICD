import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadRuns, loadScans } from '@/lib/data-store'
import { loadSupplyChainRecords } from '@/lib/supply-chain-store'
import { scansForRun, vulnerabilitySummary } from '@/lib/supply-chain'

// GET /api/supply-chain[?runId=] — per-digest supply-chain records (SBOM, signature, provenance) with the
// vulnerability summary of the producing run's scans. Viewer.
export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const runId = req.nextUrl.searchParams.get('runId')
  const records = loadSupplyChainRecords().filter(r => !runId || r.runId === runId).slice(0, 500)
  const runs = loadRuns()
  const scans = loadScans()
  const summaries = new Map<string, ReturnType<typeof vulnerabilitySummary>>()
  const out = records.map(r => {
    if (!summaries.has(r.runId)) {
      const run = runs.find(x => x.id === r.runId)
      summaries.set(r.runId, vulnerabilitySummary(run ? scansForRun(run, scans, runs) : scans.filter(s => s.runId === r.runId)))
    }
    return { ...r, vulnerabilities: summaries.get(r.runId) }
  })
  return NextResponse.json(out, { headers: { 'Cache-Control': 'no-store' } })
}
