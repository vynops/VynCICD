import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { loadEnvironments, loadRepos } from '@/lib/data-store'
import { getSettings } from '@/lib/settings-store'
import { DEFAULT_DEFINITION_PATH, MAX_DEFINITION_BYTES, parsePipelineYaml, validDefinitionPath } from '@/lib/pipeline-spec'
import { resolvePipelineDefinition, validGitRef } from '@/lib/pipeline-source'
import { deployStageProblems } from '@/lib/clusters'
import { loadTemplates } from '@/lib/template-store'

// POST /api/pipelines/validate — validate pipeline YAML.
// Body { yaml } validates text; body { repoId, branch, path? } fetches the file from the repository first.
export async function POST(req: NextRequest) {
  const auth = await requireRole(req, 'editor')
  if (auth instanceof NextResponse) return auth
  let body: { yaml?: unknown; repoId?: unknown; branch?: unknown; path?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 }) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })

  const environments = loadEnvironments()
  const envNames = environments.map(e => e.name)
  if (typeof body.yaml === 'string') {
    if (body.yaml.length > MAX_DEFINITION_BYTES * 2) return NextResponse.json({ error: 'YAML is too large.' }, { status: 413 })
    const spec = parsePipelineYaml(body.yaml, { environments: envNames, templates: loadTemplates() })
    if (!spec.ok) return NextResponse.json({ ok: false, errors: spec.errors })
    const problems = deployStageProblems(spec.stages, environments)
    return NextResponse.json(problems.length
      ? { ok: false, errors: problems.map(message => ({ message })) }
      : { ok: true, stages: spec.stages, runsOn: spec.runsOn ?? [], executor: spec.executor ?? null, templates: spec.templates ?? [], warnings: spec.warnings ?? [] })
  }

  if (typeof body.repoId !== 'string' || typeof body.branch !== 'string' || !body.branch.trim()) {
    return NextResponse.json({ error: 'Provide yaml, or repoId and branch.' }, { status: 400 })
  }
  const repo = loadRepos().find(r => r.id === body.repoId)
  if (!repo) return NextResponse.json({ error: 'Repository not found.' }, { status: 404 })
  const definitionPath = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : DEFAULT_DEFINITION_PATH
  const branch = body.branch.trim() === '**' ? 'main' : body.branch.trim()
  if (!validGitRef(branch)) return NextResponse.json({ error: 'Invalid branch.' }, { status: 400 })
  if (!validDefinitionPath(definitionPath)) return NextResponse.json({ error: 'Invalid path.' }, { status: 400 })
  const resolved = await resolvePipelineDefinition({ definitionPath }, { repoFullName: repo.fullName, ref: branch, environments: envNames, templates: loadTemplates() }, getSettings())
  if (!resolved.ok) return NextResponse.json({ ok: false, path: resolved.path, ref: resolved.ref, error: resolved.error, errors: resolved.errors ?? [{ message: resolved.error }] })
  const problems = deployStageProblems(resolved.stages, environments)
  if (problems.length) return NextResponse.json({ ok: false, path: resolved.path, ref: resolved.ref, sha: resolved.sha, errors: problems.map(message => ({ message })) })
  return NextResponse.json({ ok: true, path: resolved.path, ref: resolved.ref, sha: resolved.sha, stages: resolved.stages, runsOn: resolved.runsOn ?? [], executor: resolved.executor ?? null, templates: resolved.templates ?? [], warnings: resolved.warnings ?? [] })
}
