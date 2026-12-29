import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { recordHeartbeat, validRunnerId } from '@/lib/runner-store'

// POST /api/runner/heartbeat — runner registration and liveness { id, hostname, labels, version, capacity, running }
export async function POST(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }) }
  if (!body || typeof body !== 'object' || !validRunnerId(body.id)) {
    return NextResponse.json({ error: 'A valid runner id is required.' }, { status: 400 })
  }
  const runner = recordHeartbeat({ ...body, id: body.id as string })
  return NextResponse.json({ ok: true, runner })
}
