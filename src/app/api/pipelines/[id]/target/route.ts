import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, loadRepos } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { getArgoApplication } from '@/lib/argocd'
import { getJenkinsJobUrl } from '@/lib/jenkins'
import { describePipelineTarget } from '@/lib/pipeline-target'

// Read-only: where this pipeline deploys (resolved environment/cluster, Argo CD destination, or Jenkins links).
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const pipeline = loadPipelines().find(p => p.id === id)
  if (!pipeline) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const target = await describePipelineTarget(pipeline, {
    repo: loadRepos().find(r => r.id === pipeline.repoId),
    giteaUrl: getSettings().giteaUrl,
    getArgoApplication,
    getJenkinsJobUrl,
  })
  return NextResponse.json(target)
}
