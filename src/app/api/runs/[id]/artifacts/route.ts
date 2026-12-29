import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadRuns } from '@/lib/data-store'
import { listArtifacts } from '@/lib/artifact-store'

// GET /api/runs/[id]/artifacts — artifacts and test reports of a run
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  if (!loadRuns().some(r => r.id === id)) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
  const artifacts = listArtifacts(id).map(({ file: _file, ...rest }) => { void _file; return rest })
  return NextResponse.json({ artifacts })
}
