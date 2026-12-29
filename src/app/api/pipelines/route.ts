import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadPipelines, savePipelines, loadRepos, type Pipeline } from '@/lib/data-store'
import { recordAuditBestEffort } from '@/lib/audit-store'
import { deployEnvironments, deployStageProblems, normalizeStages } from '@/lib/clusters'
import { validateCron, withScheduleTrigger } from '@/lib/cron'
import { DEFAULT_DEFINITION_PATH, pipelineEngineFields, pipelineUsesTemplates, stageEngineProblems, type PipelineEngineInput } from '@/lib/pipeline-spec'
import { expandUiPipeline } from '@/lib/template-store'
import { stageGraphProblems } from '@/lib/stage-graph'
import { loadTeams } from '@/lib/team-store'
import { applyPipelineExtras, parsePipelineExtras } from '@/lib/pipeline-extras'
import crypto from 'crypto'

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  return NextResponse.json(loadPipelines())
}

export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'admin')
  if (auth instanceof NextResponse) {
    recordAuditBestEffort('anonymous', 'pipeline.create', 'denied', `http=${auth.status}`, req)
    return auth
  }

  let body: {
    name?: string; repoId?: string; branch?: string; triggerOn?: Pipeline['triggerOn']
    stages?: Pipeline['stages']; environments?: Pipeline['environments']; executionMode?: Pipeline['executionMode']
    jenkinsJob?: string; jenkinsfilePath?: string; jenkinsParameters?: Record<string, string>
    argoCdApplication?: string; argoCdProject?: string; schedule?: string
    extends?: string; extendsWith?: Pipeline['extendsWith']
  }
  try { body = await req.json() } catch {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=invalid_json', req)
    return NextResponse.json({ error: 'Invalid pipeline JSON.' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=invalid_body', req)
    return NextResponse.json({ error: 'Invalid pipeline details.' }, { status: 400 })
  }
  const { name, repoId, branch, triggerOn, stages, environments, executionMode, jenkinsJob, jenkinsfilePath, jenkinsParameters, argoCdApplication, argoCdProject } = body

  if (typeof name !== 'string' || !name || typeof repoId !== 'string' || !repoId
    || typeof branch !== 'string' || !branch) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=required_fields_missing', req)
    return NextResponse.json({ error: 'name, repoId, and branch are required' }, { status: 400 })
  }
  if (executionMode === 'native' && !stages?.length && (body as PipelineEngineInput).definitionSource !== 'repo' && !body.extends) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=native_stage_required', req)
    return NextResponse.json({ error: 'native pipelines require at least one stage' }, { status: 400 })
  }
  if (executionMode === 'jenkinsfile' && !jenkinsJob) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=jenkins_job_required', req)
    return NextResponse.json({ error: 'jenkinsJob is required for Jenkinsfile pipelines' }, { status: 400 })
  }
  if (executionMode === 'argocd' && !argoCdApplication) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=argocd_application_required', req)
    return NextResponse.json({ error: 'argoCdApplication is required for Argo CD pipelines' }, { status: 400 })
  }

  const repo = loadRepos().find(r => r.id === repoId)
  if (!repo) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=repository_not_found', req)
    return NextResponse.json({ error: 'repo not found' }, { status: 404 })
  }
  const extras = parsePipelineExtras(body as Record<string, unknown>, () => new Set(loadTeams().map(t => t.id)))
  if ('error' in extras) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=invalid_extras', req)
    return NextResponse.json({ error: extras.error }, { status: 400 })
  }

  const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : ''
  const scheduleError = schedule ? validateCron(schedule) : null
  if (scheduleError) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=invalid_schedule', req)
    return NextResponse.json({ error: `Schedule: ${scheduleError}` }, { status: 400 })
  }

  const isNative = executionMode !== 'jenkinsfile' && executionMode !== 'argocd'
  const engine = pipelineEngineFields(body as PipelineEngineInput)
  if (!engine.ok) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'failed', 'reason=invalid_engine_fields', req)
    return NextResponse.json({ error: engine.error }, { status: 400 })
  }
  const fromRepo = isNative && engine.fields.definitionSource === 'repo'
  const cleanStages = isNative ? normalizeStages(stages) : []
  const extendsRef = isNative && !fromRepo && typeof body.extends === 'string' && body.extends.trim() ? body.extends.trim() : undefined
  const extendsWith = extendsRef && body.extendsWith && typeof body.extendsWith === 'object' ? body.extendsWith : undefined
  const templated = isNative && !fromRepo && pipelineUsesTemplates({ stages: cleanStages, extends: extendsRef })
  const expanded = templated
    ? expandUiPipeline({ stages: cleanStages, extends: extendsRef, extendsWith, runsOn: engine.fields.runsOn, executor: engine.fields.executor })
    : null
  // Template-expanded stages are what will run, so deploy targets and environments come from them.
  const resolvedStages = expanded?.ok ? expanded.stages : cleanStages
  const problems = isNative
    ? [...(expanded && !expanded.ok ? expanded.problems : []), ...stageGraphProblems(cleanStages),
      ...stageEngineProblems(resolvedStages, engine.fields.executor), ...deployStageProblems(resolvedStages)]
    : []
  if (problems.length) {
    recordAuditBestEffort(auth.id, 'pipeline.create', 'denied', 'reason=invalid_deploy_target', req)
    return NextResponse.json({ error: problems.join(' '), problems }, { status: 400 })
  }

  const now = new Date().toISOString()
  const { triggerOn: validatedTriggers, ...otherExtras } = extras.value
  const pipeline: Pipeline = applyPipelineExtras({
    id: `p-${crypto.randomUUID().slice(0, 8)}`,
    name,
    repoId,
    repoFullName: repo.fullName,
    executionMode: executionMode === 'jenkinsfile' || executionMode === 'argocd' ? executionMode : 'native',
    branch,
    triggerOn: withScheduleTrigger(validatedTriggers ?? triggerOn ?? ['push'], !!schedule),
    ...(schedule ? { schedule } : {}),
    stages: cleanStages,
    environments: isNative ? deployEnvironments(resolvedStages) : environments ?? [],
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...(extendsRef ? { extends: extendsRef, ...(extendsWith ? { extendsWith } : {}) } : {}),
    ...(executionMode === 'jenkinsfile' ? { jenkinsJob, jenkinsfilePath: jenkinsfilePath || 'Jenkinsfile', jenkinsParameters: jenkinsParameters ?? {} } : {}),
    ...(executionMode === 'argocd' ? { argoCdApplication, argoCdProject: argoCdProject || '' } : {}),
    ...(fromRepo ? { definitionSource: 'repo' as const, definitionPath: engine.fields.definitionPath ?? DEFAULT_DEFINITION_PATH } : {}),
    ...(isNative && engine.fields.runsOn?.length ? { runsOn: engine.fields.runsOn } : {}),
    ...(isNative && engine.fields.executor ? { executor: engine.fields.executor } : {}),
  } as Pipeline, otherExtras)

  const pipelines = loadPipelines()
  pipelines.push(pipeline)
  savePipelines(pipelines)
  recordAuditBestEffort(auth.id, 'pipeline.create', 'succeeded', `pipeline=${pipeline.id};mode=${pipeline.executionMode}`, req)

  return NextResponse.json(pipeline, { status: 201 })
}
