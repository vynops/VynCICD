import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { requireRole } from '@/lib/auth'
import { loadRuns, addRun } from '@/lib/data-store'

function authRunner(req: NextRequest): boolean {
  return runnerTokenValid(req.headers.get('x-runner-token'))
}

export async function GET(req: NextRequest) {
  // Allow runner to poll pending runs without session auth
  const isRunner = authRunner(req) && req.headers.has('x-runner-token')

  if (!isRunner) {
    const auth = await requireRole(req, 'viewer')
    if (auth instanceof NextResponse) return auth
  }

  const limit = Number(req.nextUrl.searchParams.get('limit') ?? '100')
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return NextResponse.json({ error: 'limit must be a positive safe integer.' }, { status: 400 })
  }
  const pipelineId = req.nextUrl.searchParams.get('pipelineId')
  const status = req.nextUrl.searchParams.get('status')
  const from = req.nextUrl.searchParams.get('from')
  const date = req.nextUrl.searchParams.get('date')
  const executionMode = req.nextUrl.searchParams.get('executionMode')
  if (status && !['pending', 'running', 'success', 'failed', 'cancelled', 'completed', 'awaiting_approval'].includes(status)
    || executionMode && !['native', 'jenkinsfile', 'argocd'].includes(executionMode)
    || from && !Number.isFinite(Date.parse(from))
    || date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
    return NextResponse.json({ error: 'Invalid run filter.' }, { status: 400 })
  }
  let runs = loadRuns()
  if (pipelineId) runs = runs.filter(r => r.pipelineId === pipelineId)
  if (status) runs = runs.filter(r => status === 'completed' ? r.status === 'success' || r.status === 'failed' : r.status === status)
  if (executionMode) runs = runs.filter(r => (r.executionMode ?? 'native') === executionMode)
  if (from) runs = runs.filter(r => Date.parse(r.startedAt) >= Date.parse(from))
  if (date) runs = runs.filter(r => new Date(r.startedAt).toISOString().slice(0, 10) === date)
  const offset = Number(req.nextUrl.searchParams.get('offset') ?? '0')
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return NextResponse.json({ error: 'offset must be a non-negative safe integer.' }, { status: 400 })
  }
  return NextResponse.json(runs.slice(offset, offset + limit), { headers: { 'X-Total-Count': String(runs.length) } })
}

