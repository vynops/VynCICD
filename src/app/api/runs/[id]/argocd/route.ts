import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadRuns } from '@/lib/data-store'
import { refreshArgoRun } from '@/lib/external-run-refresh'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const run = loadRuns().find(item => item.id === id)
  if (!run || run.executionMode !== 'argocd') {
    return NextResponse.json({ error: 'Argo CD run not found' }, { status: 404 })
  }
  if (!run.argoCdApplication?.trim()) {
    return NextResponse.json({ error: 'This run has no saved Argo CD application reference and cannot be refreshed. Review the pipeline configuration before starting another run.' }, { status: 409 })
  }

  try {
    return NextResponse.json(await refreshArgoRun(run, req))
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Argo CD polling failed.' }, { status: 502 })
  }
}
