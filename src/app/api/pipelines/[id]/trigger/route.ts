import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, savePipelines, loadRepos, loadEnvironments } from '@/lib/data-store'
import { deployStageProblems } from '@/lib/clusters'
import { getSettings } from '@/lib/settings-store'
import { needsDefinition, resolveRunDefinition, startPipelineRun } from '@/lib/pipeline-dispatch'
import type { ResolvedDefinition } from '@/lib/pipeline-source'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { deployAccessProblem, pipelineEditProblem, usesTeams } from '@/lib/access'
import { loadTeamRefs } from '@/lib/team-store'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'pipeline.run.trigger', 'denied', `http=${auth.status}`, req)
    return auth
  }

  const { id } = await params
  const pipelines = loadPipelines()
  const idx = pipelines.findIndex(p => p.id === id)
  if (idx === -1) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'failed', `pipeline=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'Pipeline not found' }, { status: 404 })
  }

  const pipeline = pipelines[idx]
  if (!pipeline.enabled) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=disabled`, req)
    return NextResponse.json({ error: 'Pipeline is disabled' }, { status: 409 })
  }
  const isNative = (pipeline.executionMode ?? 'native') === 'native'
  const envs = isNative ? loadEnvironments() : []
  const ownerProblem = pipeline.ownerTeams?.length ? pipelineEditProblem(auth, pipeline, loadTeamRefs()) : null
  if (ownerProblem) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=team_access`, req)
    return NextResponse.json({ error: ownerProblem }, { status: 403 })
  }
  if (pipeline.executionMode === 'argocd' && !pipeline.argoCdApplication?.trim()) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'failed', `pipeline=${id};reason=argocd_application_missing`, req)
    return NextResponse.json({ error: 'Configure an Argo CD application before triggering this pipeline.' }, { status: 400 })
  }
  const repos = loadRepos()
  const repo = repos.find(r => r.id === pipeline.repoId)
  const settings = getSettings()
  const branch = pipeline.branch === '**' || /[*?{]/.test(pipeline.branch) ? 'main' : pipeline.branch
  const repoFullName = repo?.fullName ?? pipeline.repoFullName
  let definition: ResolvedDefinition | undefined
  // Repository-defined and templated pipelines are resolved first so the team, deploy and protected-environment
  // checks below apply to the stages that will actually run.
  let stages = pipeline.stages
  if (needsDefinition(pipeline)) {
    definition = await resolveRunDefinition(pipeline, { repoFullName, branch }, settings)
    stages = definition.ok ? definition.stages : []
  }
  const effective = { ...pipeline, stages }
  const teamScoped = usesTeams(effective, envs)
  const teams = teamScoped ? loadTeamRefs() : []
  // requireRole already enforced editor; team ownership only narrows access when configured.
  const accessProblem = !teamScoped ? null
    : pipelineEditProblem(auth, pipeline, teams) ?? (isNative ? deployAccessProblem(auth, effective, envs, teams) : null)
  if (accessProblem) {
    recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=team_access`, req)
    return NextResponse.json({ error: accessProblem }, { status: 403 })
  }
  if (isNative) {
    const problems = deployStageProblems(stages, envs)
    if (problems.length) {
      recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=invalid_deploy_target`, req)
      return NextResponse.json({ error: problems.join(' '), problems }, { status: 400 })
    }
    const protectedEnvs = stages
      .filter(s => s.type === 'deploy')
      .map(s => envs.find(e => e.name === s.environment))
      .filter(e => e?.protected)
      .map(e => e!.name)
    if (protectedEnvs.length && auth.role !== 'admin') {
      recordAuditBestEffort(auth.id, 'pipeline.run.trigger', 'denied', `pipeline=${id};reason=protected_environment`, req)
      return NextResponse.json({ error: `Only admins can run pipelines that deploy to protected environment(s): ${Array.from(new Set(protectedEnvs)).join(', ')}.` }, { status: 403 })
    }
  }
  const now = new Date().toISOString()

  const run = await startPipelineRun(pipeline, {
    repoFullName,
    branch,
    commit: 'manual',
    commitMessage: 'Manual run triggered',
    author: auth.name,
    authorEmail: auth.email,
    trigger: 'manual',
    cloneUrl: repo?.cloneUrl,
    provider: repo?.provider,
  }, settings, definition ? { definition } : {})
  pipelines[idx] = { ...pipeline, lastRunId: run.id, lastRunStatus: run.status, lastRunAt: now, updatedAt: now }
  savePipelines(pipelines)
  recordAuditBestEffort(auth.id, 'pipeline.run.trigger', run.status === 'failed' ? 'failed' : 'succeeded',
    `pipeline=${pipeline.id};run=${run.id};mode=${pipeline.executionMode ?? 'native'};status=${run.status}`, req)

  console.log(`[manual-trigger] pipeline=${pipeline.name} run=${run.id}`)
  if (run.status === 'failed') {
    return NextResponse.json({ ok: false, runId: run.id, error: run.error ?? 'Pipeline execution could not be started.' }, { status: 502 })
  }
  return NextResponse.json({ ok: true, runId: run.id }, { status: 201 })
}
