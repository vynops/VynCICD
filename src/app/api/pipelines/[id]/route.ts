import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, savePipelines, type Pipeline } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { deployEnvironments, deployStageProblems, normalizeStages } from '@/lib/clusters'
import { deleteScopeSecrets } from '@/lib/vault-store'
import { validateCron, withScheduleTrigger } from '@/lib/cron'
import { DEFAULT_DEFINITION_PATH, pipelineEngineFields, pipelineUsesTemplates, stageEngineProblems, type PipelineEngineInput } from '@/lib/pipeline-spec'
import { expandUiPipeline } from '@/lib/template-store'
import { stageGraphProblems } from '@/lib/stage-graph'
import { pipelineEditProblem, usesTeams } from '@/lib/access'
import { loadTeamRefs, loadTeams } from '@/lib/team-store'
import { applyPipelineExtras, parsePipelineExtras, sameTeams } from '@/lib/pipeline-extras'

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'pipeline.update', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  let body: Partial<Pipeline>
  try { body = await req.json() } catch {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=invalid_json`, req)
    return NextResponse.json({ error: 'Invalid pipeline JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=invalid_body`, req)
    return NextResponse.json({ error: 'Invalid pipeline details.' }, { status: 400 })
  }
  const pipelines = loadPipelines()
  const idx = pipelines.findIndex(p => p.id === id)
  if (idx === -1) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const accessProblem = usesTeams(pipelines[idx]) ? pipelineEditProblem(auth, pipelines[idx], loadTeamRefs()) : null
  if (accessProblem) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'denied', `pipeline=${id};reason=not_owner`, req)
    return NextResponse.json({ error: accessProblem }, { status: 403 })
  }
  if ('ownerTeams' in body && auth.role !== 'admin' && !sameTeams(Array.isArray(body.ownerTeams) ? body.ownerTeams : undefined, pipelines[idx].ownerTeams)) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'denied', `pipeline=${id};reason=owner_change_requires_admin`, req)
    return NextResponse.json({ error: 'Only admins can change which teams own a pipeline.' }, { status: 403 })
  }
  const extras = parsePipelineExtras(body as Record<string, unknown>, () => new Set(loadTeams().map(t => t.id)))
  if ('error' in extras) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=invalid_extras`, req)
    return NextResponse.json({ error: extras.error }, { status: 400 })
  }
  const merged: Pipeline = applyPipelineExtras({ ...pipelines[idx], ...body }, extras.value)
  const engine = pipelineEngineFields(body as PipelineEngineInput)
  if (!engine.ok) {
    recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=invalid_engine_fields`, req)
    return NextResponse.json({ error: engine.error }, { status: 400 })
  }
  if (body.definitionSource !== undefined) merged.definitionSource = engine.fields.definitionSource === 'repo' ? 'repo' : undefined
  if (body.definitionPath !== undefined) merged.definitionPath = engine.fields.definitionPath
  if (body.runsOn !== undefined) merged.runsOn = engine.fields.runsOn?.length ? engine.fields.runsOn : undefined
  if (body.executor !== undefined) merged.executor = engine.fields.executor
  if (merged.definitionSource === 'repo' && !merged.definitionPath) merged.definitionPath = DEFAULT_DEFINITION_PATH
  if (body.schedule !== undefined) {
    const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : ''
    const scheduleError = schedule ? validateCron(schedule) : null
    if (scheduleError) {
      recordAuditBestEffort(auth.id, 'pipeline.update', 'failed', `pipeline=${id};reason=invalid_schedule`, req)
      return NextResponse.json({ error: `Schedule: ${scheduleError}` }, { status: 400 })
    }
    merged.schedule = schedule || undefined
    merged.triggerOn = withScheduleTrigger(merged.triggerOn, !!schedule)
  }
  const isNative = (merged.executionMode ?? 'native') === 'native'
  if ('extends' in body) merged.extends = typeof body.extends === 'string' && body.extends.trim() ? body.extends.trim() : undefined
  if (!merged.extends) merged.extendsWith = undefined
  else if ('extendsWith' in body) {
    merged.extendsWith = body.extendsWith && typeof body.extendsWith === 'object' && !Array.isArray(body.extendsWith) ? body.extendsWith : undefined
  }
  if (isNative && (body.stages !== undefined || 'extends' in body || 'extendsWith' in body)) {
    if (body.stages !== undefined) merged.stages = normalizeStages(body.stages)
    const templated = merged.definitionSource !== 'repo' && pipelineUsesTemplates(merged)
    const expanded = templated ? expandUiPipeline(merged) : null
    const resolvedStages = expanded?.ok ? expanded.stages : merged.stages
    merged.environments = deployEnvironments(resolvedStages)
    const problems = [...(expanded && !expanded.ok ? expanded.problems : []), ...stageGraphProblems(merged.stages),
      ...stageEngineProblems(resolvedStages, merged.executor), ...deployStageProblems(resolvedStages)]
    if (problems.length) {
      recordAuditBestEffort(auth.id, 'pipeline.update', 'denied', `pipeline=${id};reason=invalid_deploy_target`, req)
      return NextResponse.json({ error: problems.join(' '), problems }, { status: 400 })
    }
  }
  pipelines[idx] = { ...merged, updatedAt: new Date().toISOString() }
  savePipelines(pipelines)
  recordAuditBestEffort(auth.id, 'pipeline.update', 'succeeded', `pipeline=${id};fields=${Object.keys(body).sort().join(',')}`, req)
  return NextResponse.json(pipelines[idx])
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'pipeline.delete', 'denied', `http=${auth.status}`, req)
    return auth
  }
  const { id } = await params
  const pipelines = loadPipelines()
  const idx = pipelines.findIndex(p => p.id === id)
  if (idx === -1) {
    recordAuditBestEffort(auth.id, 'pipeline.delete', 'failed', `pipeline=${id};reason=not_found`, req)
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  savePipelines(pipelines.filter(p => p.id !== id))
  try { deleteScopeSecrets('pipeline', id) } catch (error) { console.error('[secrets] pipeline cleanup failed', error) }
  recordAuditBestEffort(auth.id, 'pipeline.delete', 'succeeded', `pipeline=${id}`, req)
  return new NextResponse(null, { status: 204 })
}
