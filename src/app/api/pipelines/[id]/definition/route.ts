import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, loadPipelines, loadRepos } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { resolvePipelineDefinition, validGitRef } from '@/lib/pipeline-source'
import { deployStageProblems } from '@/lib/clusters'
import { validDefinitionPath } from '@/lib/pipeline-spec'

// GET /api/pipelines/[id]/definition?branch=&path= — preview the pipeline's repository file as parsed stages.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id } = await params
  const pipeline = loadPipelines().find(p => p.id === id)
  if (!pipeline) return NextResponse.json({ error: 'Pipeline not found.' }, { status: 404 })
  const repo = loadRepos().find(r => r.id === pipeline.repoId)
  const branchParam = req.nextUrl.searchParams.get('branch')?.trim()
  const pathParam = req.nextUrl.searchParams.get('path')?.trim()
  const branch = branchParam || (pipeline.branch === '**' ? 'main' : pipeline.branch)
  if (!validGitRef(branch)) return NextResponse.json({ error: 'Invalid branch.' }, { status: 400 })
  if (pathParam && !validDefinitionPath(pathParam)) return NextResponse.json({ error: 'Invalid path.' }, { status: 400 })

  const environments = loadEnvironments()
  const resolved = await resolvePipelineDefinition({ definitionPath: pathParam || pipeline.definitionPath },
    { repoFullName: repo?.fullName ?? pipeline.repoFullName, ref: branch, environments: environments.map(e => e.name) }, getSettings())
  if (!resolved.ok) return NextResponse.json({ ok: false, path: resolved.path, ref: resolved.ref, error: resolved.error, errors: resolved.errors ?? [{ message: resolved.error }] })
  const problems = deployStageProblems(resolved.stages, environments)
  if (problems.length) return NextResponse.json({ ok: false, path: resolved.path, ref: resolved.ref, sha: resolved.sha, errors: problems.map(message => ({ message })) })
  return NextResponse.json({ ok: true, path: resolved.path, ref: resolved.ref, sha: resolved.sha, stages: resolved.stages, runsOn: resolved.runsOn ?? [], executor: resolved.executor ?? null })
}
