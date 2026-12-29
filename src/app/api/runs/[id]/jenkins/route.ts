import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { getJenkinsConsole } from '@/lib/jenkins'
import { loadRuns } from '@/lib/data-store'
import { refreshJenkinsRun } from '@/lib/external-run-refresh'

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const run = loadRuns().find(item => item.id === id)
  if (!run || run.executionMode !== 'jenkinsfile') return NextResponse.json({ error: 'Jenkins run not found' }, { status: 404 })

  const latest = await refreshJenkinsRun(run, req)
  let consoleText = ''
  if (latest.jenkinsBuildUrl) consoleText = await getJenkinsConsole(latest.jenkinsBuildUrl).catch(() => '')
  return NextResponse.json({ run: latest, consoleText })
}
