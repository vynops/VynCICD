import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { claimRuns, cleanLabels, recordHeartbeat, validRunnerId } from '@/lib/runner-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

// POST /api/runner/claim { runnerId, labels, max } — atomically hand pending native runs to a runner
// whose labels include every label the run requires.
export async function POST(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let body: { runnerId?: unknown; labels?: unknown; max?: unknown; hostname?: unknown; version?: unknown; capacity?: unknown; running?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }) }
  if (!body || typeof body !== 'object' || !validRunnerId(body.runnerId)) {
    return NextResponse.json({ error: 'A valid runnerId is required.' }, { status: 400 })
  }
  const max = Number.isInteger(body.max) ? Math.min(20, Math.max(0, body.max as number)) : 1
  const labels = cleanLabels(body.labels)
  recordHeartbeat({ id: body.runnerId, hostname: body.hostname, labels, version: body.version, capacity: body.capacity, running: body.running })
  const runs = claimRuns(body.runnerId, labels, max)
  for (const run of runs) {
    recordAuditBestEffort('runner', 'pipeline.run.claim', 'succeeded', `pipeline=${run.pipelineId};run=${run.id};runner=${body.runnerId}`, req)
  }
  return NextResponse.json({ runs })
}
