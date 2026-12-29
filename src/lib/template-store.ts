import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'
import type { Pipeline, PipelineStage } from '@/lib/data-store'
import { resolveUiPipeline, templateBodyProblems, uiTemplateFieldProblems } from '@/lib/pipeline-spec'
import {
  compareSemver, normalizeTemplateInputs, parseSemver, TEMPLATE_NAME_RE,
  type PipelineTemplate, type TemplateKind, type TemplateVersion,
} from '@/lib/template-spec'

// Reusable pipeline templates. Published versions are immutable: only `deprecated` can change.

const DATA_DIR = path.join(process.cwd(), 'data')
const FILE = 'templates.json'
const TEMPLATES_FILE = path.join(DATA_DIR, FILE)

export function loadTemplates(): PipelineTemplate[] {
  if (databaseEnabled()) return dbLoad<PipelineTemplate[]>(FILE) ?? []
  if (!fs.existsSync(TEMPLATES_FILE)) return []
  try { return JSON.parse(fs.readFileSync(TEMPLATES_FILE, 'utf8')) as PipelineTemplate[] } catch (error) {
    console.error('[templates] Unable to read template storage')
    throw error
  }
}

export function saveTemplates(templates: PipelineTemplate[]): void {
  if (databaseEnabled()) { dbSave(FILE, templates); return }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(TEMPLATES_FILE, JSON.stringify(templates, null, 2), 'utf8')
}

export type TemplateResult = { ok: true; template: PipelineTemplate; version?: TemplateVersion } | { ok: false; error: string; status: number }

/**
 * Publish a version. Creates the template when `name` is new (kind/description required then).
 * Versions must be valid semver, unique and higher than every published version.
 */
export function publishTemplateVersion(
  templates: PipelineTemplate[], body: unknown, actor: string, now = new Date().toISOString(),
  owner?: { userId: string; ownerTeams: string[] },
): TemplateResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Invalid template details.', status: 400 }
  const b = body as Record<string, unknown>
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!TEMPLATE_NAME_RE.test(name)) return { ok: false, error: 'Template name must be 1-63 lower-case letters, digits, ".", "_" or "-".', status: 400 }
  const version = typeof b.version === 'string' ? b.version.trim() : ''
  if (!parseSemver(version)) return { ok: false, error: 'version must be semantic, e.g. 1.0.0.', status: 400 }
  const inputs = normalizeTemplateInputs(b.inputs)
  if (!inputs.ok) return { ok: false, error: inputs.error, status: 400 }
  const yamlBody = typeof b.body === 'string' ? b.body : ''

  let template = templates.find(t => t.name === name)
  if (template) {
    if (b.kind !== undefined && b.kind !== template.kind) return { ok: false, error: `Template "${name}" is a ${template.kind} template; the kind of a template cannot change.`, status: 400 }
    if (template.versions.some(v => v.version === version)) return { ok: false, error: `Version ${version} of "${name}" is already published. Published versions cannot be changed; publish a new version.`, status: 409 }
    const latest = template.versions.map(v => v.version).sort(compareSemver).pop()
    if (latest && compareSemver(version, latest) <= 0) return { ok: false, error: `Version ${version} must be higher than the latest published version ${latest}.`, status: 409 }
  } else if (b.kind !== 'stages' && b.kind !== 'pipeline') {
    return { ok: false, error: 'kind must be "stages" or "pipeline".', status: 400 }
  }
  const kind = (template?.kind ?? b.kind) as TemplateKind
  const problems = templateBodyProblems(kind, yamlBody, inputs.inputs, templates, name)
  if (problems.length) return { ok: false, error: `Template body is invalid: ${problems.slice(0, 5).join(' ')}`, status: 400 }

  const entry: TemplateVersion = {
    version, body: yamlBody, inputs: inputs.inputs, publishedAt: now, publishedBy: actor,
    ...(typeof b.changelog === 'string' && b.changelog.trim() ? { changelog: b.changelog.trim().slice(0, 2000) } : {}),
  }
  if (!template) {
    template = {
      id: crypto.randomUUID(), name, kind,
      description: typeof b.description === 'string' ? b.description.trim().slice(0, 500) : '',
      versions: [], createdAt: now, updatedAt: now,
      ...(owner?.ownerTeams.length ? { ownerTeams: owner.ownerTeams } : {}),
      ...(owner ? { createdById: owner.userId } : {}),
    }
    templates.push(template)
  } else if (typeof b.description === 'string') {
    template.description = b.description.trim().slice(0, 500)
  }
  template.versions.push(entry)
  template.updatedAt = now
  return { ok: true, template, version: entry }
}

/**
 * Expand a UI-defined pipeline that uses templates (save-time check). Returns the resolved stages so callers
 * validate deploy targets and record environments from what will actually run.
 */
export function expandUiPipeline(pipeline: Pick<Pipeline, 'stages' | 'extends' | 'extendsWith' | 'runsOn' | 'executor'>, environments?: string[]):
  { ok: true; stages: PipelineStage[]; templates: string[] } | { ok: false; problems: string[] } {
  const fieldProblems = uiTemplateFieldProblems(pipeline.stages ?? [], pipeline.extends, pipeline.extendsWith)
  if (fieldProblems.length) return { ok: false, problems: fieldProblems }
  const spec = resolveUiPipeline(pipeline, { templates: loadTemplates(), ...(environments ? { environments } : {}) })
  if (!spec.ok) return { ok: false, problems: spec.errors.map(e => e.message) }
  return { ok: true, stages: spec.stages, templates: spec.templates ?? [] }
}

/** Deprecate (or un-deprecate) a whole template or one version. Bodies are never modified. */
export function setTemplateDeprecation(template: PipelineTemplate, body: unknown, now = new Date().toISOString()): TemplateResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Invalid request.', status: 400 }
  const b = body as Record<string, unknown>
  if (typeof b.deprecated !== 'boolean') return { ok: false, error: 'deprecated must be true or false.', status: 400 }
  const extraKeys = Object.keys(b).filter(k => !['deprecated', 'version', 'message'].includes(k))
  if (extraKeys.length) return { ok: false, error: `Published templates are immutable; only deprecation can change (unexpected "${extraKeys[0]}").`, status: 400 }
  const message = typeof b.message === 'string' && b.message.trim() ? b.message.trim().slice(0, 300) : undefined
  const apply = (target: { deprecated?: boolean; deprecationMessage?: string }) => {
    if (b.deprecated) { target.deprecated = true; if (message) target.deprecationMessage = message; else delete target.deprecationMessage }
    else { delete target.deprecated; delete target.deprecationMessage }
  }
  if (b.version !== undefined) {
    const version = template.versions.find(v => v.version === b.version)
    if (!version) return { ok: false, error: `Version ${String(b.version).slice(0, 40)} does not exist.`, status: 404 }
    apply(version)
    template.updatedAt = now
    return { ok: true, template, version }
  }
  apply(template)
  template.updatedAt = now
  return { ok: true, template }
}
