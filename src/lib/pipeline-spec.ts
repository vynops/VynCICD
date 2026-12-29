import { isMap, isScalar, isSeq, LineCounter, parse as parseYaml, parseDocument, stringify as stringifyYaml, type Pair, type YAMLMap } from 'yaml'
import type { DeployStageFields, PipelineStage, StageExecutor } from '@/lib/data-store'
import { findCycle } from '@/lib/stage-graph'
import { deployDefinitionProblems, normalizeDeployFields } from '@/lib/deploy-spec'
import { STRATEGY_KEYS } from '@/lib/deploy-strategy'
import { pickSupplyChainFields, SUPPLY_CHAIN_KEYS, supplyChainStageProblems, wantsSupplyChain } from '@/lib/supply-chain'
import {
  MAX_TEMPLATE_BYTES, MAX_TEMPLATE_DEPTH, resolveInputs, resolveTemplateRef, sampleInputs, substituteInputs,
  type InputValue, type PipelineTemplate, type TemplateInput, type TemplateKind,
} from '@/lib/template-spec'

// Pipeline-as-code: parse and validate a repository pipeline file (default .vyncicd.yml) into stages.
// Pure (no fs/network) so the server, the validate API and tests share one implementation.

export const DEFAULT_DEFINITION_PATH = '.vyncicd.yml'
export const MAX_DEFINITION_BYTES = 256 * 1024
export const STAGE_TYPES: PipelineStage['type'][] = ['run', 'test', 'build', 'scan', 'deploy', 'notify', 'manual']
export const EXECUTORS: StageExecutor[] = ['shell', 'kubernetes']
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/

const TOP_KEYS = ['version', 'runsOn', 'executor', 'stages', 'extends', 'with'] as const
const USES_KEYS = ['uses', 'with', 'name', 'needs'] as const
const STAGE_KEYS = ['name', 'type', 'run', 'image', 'manifest', 'environment', 'allowFailure', 'timeoutMinutes',
  'retryCount', 'needs', 'artifacts', 'cache', 'reports', 'runsOn', 'executor', 'sbom', 'sign', 'provenance', 'images',
  'deployTool', 'chart', 'chartVersion', 'release', 'namespace', 'valuesFiles', 'set', 'helmTimeout', 'overlay',
  ...STRATEGY_KEYS] as const
const DEPLOY_KEYS = ['deployTool', 'chart', 'chartVersion', 'release', 'namespace', 'valuesFiles', 'set', 'helmTimeout', 'overlay',
  ...STRATEGY_KEYS] as const

export interface SpecError { line?: number; message: string }

export interface PipelineSpec {
  stages: PipelineStage[]
  runsOn?: string[]
  executor?: StageExecutor
  /** Resolved template versions (`name@1.2.3`) the stages were expanded from. */
  templates?: string[]
  warnings?: string[]
}

export type SpecResult = ({ ok: true } & PipelineSpec) | { ok: false; errors: SpecError[] }

export interface SpecOptions {
  /** Known environment names; when given, deploy stages must target one of them. */
  environments?: string[]
  /** Published templates for `uses:` stages and `extends:`; when absent, template references are rejected. */
  templates?: PipelineTemplate[]
  /** Internal: template names currently being expanded (cycle and depth detection). */
  templateChain?: string[]
}

interface StageGroup { group: true; name: string; needs?: string[]; stages: PipelineStage[]; node: unknown }

type TemplateLoad = { ok: true; spec: PipelineSpec; ref: string; refs: string[]; warnings: string[] } | { ok: false; errors: string[] }

/** Resolve a template reference, check and substitute its inputs, and parse its body (recursively). */
function loadTemplate(ref: unknown, given: unknown, kind: TemplateKind, label: string, options: SpecOptions): TemplateLoad {
  if (!options.templates) return { ok: false, errors: [`${label}: templates are not available here.`] }
  const chain = options.templateChain ?? []
  const resolved = resolveTemplateRef(options.templates, ref)
  if (!resolved.ok) return { ok: false, errors: [`${label}: ${resolved.error}`] }
  const { template, version } = resolved
  if (chain.includes(template.name)) return { ok: false, errors: [`${label}: template cycle ${[...chain, template.name].join(' -> ')}.`] }
  if (chain.length >= MAX_TEMPLATE_DEPTH) return { ok: false, errors: [`${label}: templates can be nested at most ${MAX_TEMPLATE_DEPTH} levels deep (${[...chain, template.name].join(' -> ')}).`] }
  if (template.kind !== kind) {
    return { ok: false, errors: [`${label}: template "${template.name}" is a ${template.kind} template; ${kind === 'stages' ? '"uses" needs a stages template' : '"extends" needs a pipeline template'}.`] }
  }
  const inputs = resolveInputs(version.inputs, given, `${label} (${resolved.ref})`)
  if (!inputs.ok) return { ok: false, errors: inputs.errors }
  const body = expandTemplateBody(version.body, template.kind, version.inputs, inputs.values)
  if (!body.ok) return { ok: false, errors: body.errors.map(e => `${label}: template ${resolved.ref}: ${e}`) }
  const spec = parsePipelineYaml(body.text, { ...options, templateChain: [...chain, template.name] })
  if (!spec.ok) return { ok: false, errors: spec.errors.map(e => `${label}: template ${resolved.ref}: ${e.message}`) }
  return {
    ok: true, spec, ref: resolved.ref, refs: [resolved.ref, ...(spec.templates ?? [])],
    warnings: [...(resolved.warning ? [resolved.warning] : []), ...(spec.warnings ?? [])],
  }
}

/** Substitute inputs into a template body and return pipeline YAML ready for parsePipelineYaml. */
function expandTemplateBody(body: string, kind: TemplateKind, declared: TemplateInput[], values: Record<string, InputValue>):
  { ok: true; text: string } | { ok: false; errors: string[] } {
  let parsed: unknown
  try { parsed = parseYaml(body, { uniqueKeys: true }) } catch (error) {
    return { ok: false, errors: [`YAML syntax: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`] }
  }
  if (kind === 'stages' && Array.isArray(parsed)) parsed = { stages: parsed }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, errors: ['body must be a mapping with a "stages" list.'] }
  if (kind === 'stages') {
    const extra = Object.keys(parsed).filter(k => !['stages', 'runsOn', 'executor', 'version'].includes(k))
    if (extra.length) return { ok: false, errors: [`a stages template may only contain stages, runsOn and executor (found "${extra[0]}").`] }
  }
  const errors: string[] = []
  const substituted = substituteInputs(parsed, values, declared.map(d => d.name), errors)
  if (errors.length) return { ok: false, errors }
  return { ok: true, text: stringifyYaml(substituted) }
}

/**
 * Validate a template version before publishing: the body must parse as a valid pipeline (kind pipeline) or
 * stage list (kind stages) with sample input values, and every `${{ inputs.x }}` must be declared.
 */
export function templateBodyProblems(kind: TemplateKind, body: string, inputs: TemplateInput[], templates: PipelineTemplate[], selfName?: string): string[] {
  if (typeof body !== 'string' || !body.trim()) return ['Template body is empty.']
  if (new TextEncoder().encode(body).length > MAX_TEMPLATE_BYTES) return [`Template body is larger than ${MAX_TEMPLATE_BYTES / 1024} KB.`]
  const expanded = expandTemplateBody(body, kind, inputs, sampleInputs(inputs))
  if (!expanded.ok) return expanded.errors
  const spec = parsePipelineYaml(expanded.text, { templates, templateChain: selfName ? [selfName] : [] })
  return spec.ok ? [] : spec.errors.map(e => e.message)
}

/**
 * Flatten plain stages and expanded template groups. Group stage names are already prefixed; `needs` on a
 * group name means "after all of that group's final stages". When the result is a DAG but the file listed
 * stages without `needs` (implicit order), that order is made explicit so it is preserved.
 */
function assembleStages(order: (PipelineStage | StageGroup)[]): PipelineStage[] {
  const isGroup = (x: PipelineStage | StageGroup): x is StageGroup => 'group' in x
  const groups = order.filter(isGroup)
  const outerNeeds = order.some(x => isGroup(x) ? !!x.needs : !!x.dependsOn)
  const dag = outerNeeds || groups.some(g => g.stages.some(s => s.dependsOn))
  if (!dag) return order.flatMap(x => isGroup(x) ? x.stages : [x])

  const leaves = new Map<string, string[]>()
  for (const g of groups) {
    if (!g.stages.some(s => s.dependsOn)) g.stages.forEach((s, i) => { s.dependsOn = i ? [g.stages[i - 1].name] : [] })
    const used = new Set(g.stages.flatMap(s => s.dependsOn ?? []))
    leaves.set(g.name, g.stages.filter(s => !used.has(s.name)).map(s => s.name))
  }
  const rewire = (deps: string[]) => Array.from(new Set(deps.flatMap(d => leaves.get(d) ?? [d])))
  const out: PipelineStage[] = []
  let previous: string[] = []
  for (const item of order) {
    if (isGroup(item)) {
      const after = outerNeeds ? rewire(item.needs ?? []) : previous
      for (const s of item.stages) {
        if (!s.dependsOn?.length) s.dependsOn = [...after]
        out.push(s)
      }
      previous = leaves.get(item.name) ?? []
    } else {
      item.dependsOn = outerNeeds ? rewire(item.dependsOn ?? []) : [...previous]
      out.push(item)
      previous = [item.name]
    }
  }
  return out
}

/** `extends`: file stages replace template stages of the same name, others are appended after them. */
function mergeExtends(base: PipelineStage[], own: PipelineStage[]): PipelineStage[] {
  const merged = base.map(s => ({ ...s }))
  const dag = merged.some(s => s.dependsOn) || own.some(s => s.dependsOn)
  const baseLeaves = () => {
    const used = new Set(merged.flatMap(s => s.dependsOn ?? []))
    return merged.filter(s => !used.has(s.name)).map(s => s.name)
  }
  if (dag && !merged.some(s => s.dependsOn)) merged.forEach((s, i) => { s.dependsOn = i ? [merged[i - 1].name] : [] })
  const appended: PipelineStage[] = []
  for (const stage of own) {
    const idx = merged.findIndex(s => s.name === stage.name)
    if (idx !== -1) merged[idx] = { ...stage, ...(dag && !stage.dependsOn ? { dependsOn: merged[idx].dependsOn ?? [] } : {}) }
    else appended.push(stage)
  }
  if (dag && appended.length && !own.some(s => s.dependsOn)) {
    let previous = baseLeaves()
    for (const s of appended) { s.dependsOn = previous; previous = [s.name] }
  } else if (dag) {
    const after = baseLeaves()
    for (const s of appended) if (!s.dependsOn) s.dependsOn = after
  }
  return [...merged, ...appended]
}

/** True for a safe repository-relative file path (no traversal, no absolute paths, no option-like names). */
export function validDefinitionPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
    && /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('/') && !value.startsWith('-')
    && !value.split('/').some(seg => seg === '..' || seg === '')
}

/** Workspace-relative path or glob used by artifacts, cache and reports. */
export function validWorkspaceGlob(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 300
    && !value.startsWith('/') && !value.startsWith('-') && !/^[A-Za-z]:/.test(value)
    && !value.includes('\\') && !value.includes('\0') && !value.split('/').includes('..')
}

/** Normalise a runsOn value (string or list) into a sorted, de-duplicated label list, or null when invalid. */
export function normalizeLabels(value: unknown): string[] | null {
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null
  if (!list) return null
  const labels = list.map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
  if (list.some(v => typeof v !== 'string') || labels.some(l => !LABEL_RE.test(l))) return null
  return Array.from(new Set(labels)).sort()
}

export function parsePipelineYaml(text: string, options: SpecOptions = {}): SpecResult {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, errors: [{ message: 'Pipeline file is empty.' }] }
  if (new TextEncoder().encode(text).length > MAX_DEFINITION_BYTES) {
    return { ok: false, errors: [{ message: `Pipeline file is larger than ${MAX_DEFINITION_BYTES / 1024} KB.` }] }
  }
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: false })
  const errors: SpecError[] = []
  const lineOf = (node: unknown): number | undefined => {
    const range = (node as { range?: [number, number, number] } | null | undefined)?.range
    return range ? lineCounter.linePos(range[0]).line : undefined
  }
  const err = (node: unknown, message: string) => errors.push({ line: lineOf(node), message })

  for (const e of doc.errors) errors.push({ line: e.linePos?.[0]?.line, message: `YAML syntax: ${e.message.split('\n')[0]}` })
  if (errors.length) return { ok: false, errors }

  const root = doc.contents
  if (!isMap(root)) return { ok: false, errors: [{ line: lineOf(root), message: 'Pipeline file must be a mapping with a "stages" list.' }] }

  const pairs = mapPairs(root)
  for (const [key, pair] of pairs) {
    if (!(TOP_KEYS as readonly string[]).includes(key)) err(pair.key, `Unknown top-level key "${key}". Allowed: ${TOP_KEYS.join(', ')}.`)
  }
  const version = pairs.get('version')
  if (version && !(isScalar(version.value) && (version.value.value === 1 || version.value.value === '1'))) err(version.value, 'version must be 1.')

  let runsOn: string[] | undefined
  const runsOnPair = pairs.get('runsOn')
  if (runsOnPair) {
    const labels = normalizeLabels(isSeq(runsOnPair.value) ? runsOnPair.value.toJSON() : scalarValue(runsOnPair.value))
    if (!labels) err(runsOnPair.value, 'runsOn must be a label or a list of labels (letters, digits, ".", "_" or "-").')
    else runsOn = labels
  }
  let executor: StageExecutor | undefined
  const executorPair = pairs.get('executor')
  if (executorPair) {
    const value = scalarValue(executorPair.value)
    if (!EXECUTORS.includes(value as StageExecutor)) err(executorPair.value, `executor must be one of: ${EXECUTORS.join(', ')}.`)
    else executor = value as StageExecutor
  }

  const stagesPair = pairs.get('stages')
  const extendsPair = pairs.get('extends')
  const withPair = pairs.get('with')
  if (withPair && !extendsPair) err(withPair.key, '"with" is only valid together with "extends".')
  if (!stagesPair && !extendsPair) return { ok: false, errors: [...errors, { line: lineOf(root), message: 'Missing required "stages" list.' }] }
  if (stagesPair && (!isSeq(stagesPair.value) || stagesPair.value.items.length === 0)) {
    err(stagesPair.value ?? stagesPair.key, '"stages" must be a non-empty list.')
    return { ok: false, errors }
  }

  const stages: PipelineStage[] = []
  const order: (PipelineStage | StageGroup)[] = []
  const templateRefs: string[] = []
  let templateFailed = false
  const warnings: string[] = []
  const nameNodes = new Map<string, unknown>()
  const needsNodes: { stage: string; node: unknown; deps: string[] }[] = []
  const environments = options.environments
  const stageItems = stagesPair && isSeq(stagesPair.value) ? stagesPair.value.items : []

  stageItems.forEach((item, index) => {
    const label = `Stage ${index + 1}`
    if (isMap(item) && mapPairs(item).has('uses')) {
      const group = expandUsesStage(item, label)
      if (group) order.push(group)
      return
    }
    if (!isMap(item)) { err(item, `${label} must be a mapping.`); return }
    const sp = mapPairs(item)
    for (const [key, pair] of sp) {
      if (!(STAGE_KEYS as readonly string[]).includes(key)) err(pair.key, `${label}: unknown key "${key}". Allowed: ${STAGE_KEYS.join(', ')}.`)
    }
    const str = (key: string): string | undefined => {
      const pair = sp.get(key)
      if (!pair) return undefined
      const value = scalarValue(pair.value)
      if (typeof value !== 'string' || !value.trim()) { err(pair.value ?? pair.key, `${label}: "${key}" must be a non-empty string.`); return undefined }
      return value
    }
    const int = (key: string, min: number, max: number): number | undefined => {
      const pair = sp.get(key)
      if (!pair) return undefined
      const value = scalarValue(pair.value)
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        err(pair.value ?? pair.key, `${label}: "${key}" must be a whole number from ${min} to ${max}.`)
        return undefined
      }
      return value
    }

    const name = str('name')
    if (!sp.get('name')) err(item, `${label}: "name" is required.`)
    const stageLabel = name ? `Stage "${name}"` : label
    if (name && !NAME_RE.test(name)) err(sp.get('name')!.value, `${stageLabel}: name must be 1-63 letters, digits, ".", "_" or "-", starting with a letter or digit.`)
    if (name && nameNodes.has(name)) err(sp.get('name')!.value, `Duplicate stage name "${name}" (first defined on line ${lineOf(nameNodes.get(name)) ?? '?'}).`)
    if (name && !nameNodes.has(name)) nameNodes.set(name, sp.get('name')!.value)

    const typeValue = sp.get('type') ? scalarValue(sp.get('type')!.value) : 'run'
    if (!STAGE_TYPES.includes(typeValue as PipelineStage['type'])) {
      err(sp.get('type')!.value, `${stageLabel}: type must be one of: ${STAGE_TYPES.join(', ')}.`)
    }
    const type = (STAGE_TYPES.includes(typeValue as PipelineStage['type']) ? typeValue : 'run') as PipelineStage['type']

    const stage: PipelineStage = { name: name ?? `stage-${index + 1}`, type }
    const run = str('run'); if (run) stage.run = run
    const image = str('image'); if (image) stage.image = image
    const manifest = str('manifest'); if (manifest) stage.manifest = manifest
    const environment = str('environment'); if (environment) stage.environment = environment.trim()

    const allowFailure = sp.get('allowFailure')
    if (allowFailure) {
      const value = scalarValue(allowFailure.value)
      if (typeof value !== 'boolean') err(allowFailure.value, `${stageLabel}: "allowFailure" must be true or false.`)
      else stage.allowFailure = value
    }
    const timeout = int('timeoutMinutes', 1, 1440); if (timeout !== undefined) stage.timeoutMinutes = timeout
    const retries = int('retryCount', 0, 10); if (retries !== undefined) stage.retryCount = retries

    const needsPair = sp.get('needs')
    if (needsPair) {
      const raw = isSeq(needsPair.value) ? needsPair.value.items.map(scalarValue) : [scalarValue(needsPair.value)]
      if (raw.some(v => typeof v !== 'string' || !v.trim())) err(needsPair.value, `${stageLabel}: "needs" must be a stage name or a list of stage names.`)
      else {
        const deps = Array.from(new Set(raw.map(v => (v as string).trim())))
        stage.dependsOn = deps
        needsNodes.push({ stage: stage.name, node: needsPair.value, deps })
      }
    }

    const runsOnStage = sp.get('runsOn')
    if (runsOnStage) {
      const labels = normalizeLabels(isSeq(runsOnStage.value) ? runsOnStage.value.toJSON() : scalarValue(runsOnStage.value))
      if (!labels) err(runsOnStage.value, `${stageLabel}: runsOn must be a label or a list of labels.`)
      else stage.runsOn = labels
    }
    const executorStage = sp.get('executor')
    if (executorStage) {
      const value = scalarValue(executorStage.value)
      if (!EXECUTORS.includes(value as StageExecutor)) err(executorStage.value, `${stageLabel}: executor must be one of: ${EXECUTORS.join(', ')}.`)
      else stage.executor = value as StageExecutor
    }

    const artifactsPair = sp.get('artifacts')
    if (artifactsPair) {
      const sub = isMap(artifactsPair.value) ? mapPairs(artifactsPair.value) : null
      if (!sub) err(artifactsPair.value, `${stageLabel}: "artifacts" must be a mapping with "paths".`)
      else {
        for (const [key, pair] of sub) if (key !== 'paths' && key !== 'expireDays') err(pair.key, `${stageLabel}: unknown artifacts key "${key}". Allowed: paths, expireDays.`)
        const paths = globList(sub.get('paths'), artifactsPair.value, `${stageLabel}: artifacts.paths`, err)
        const expirePair = sub.get('expireDays')
        const expire = expirePair ? scalarValue(expirePair.value) : undefined
        if (expirePair && (typeof expire !== 'number' || !Number.isInteger(expire) || expire < 1 || expire > 365)) {
          err(expirePair.value, `${stageLabel}: artifacts.expireDays must be a whole number from 1 to 365.`)
        }
        if (paths) stage.artifacts = { paths, ...(typeof expire === 'number' && Number.isInteger(expire) && expire >= 1 && expire <= 365 ? { expireDays: expire } : {}) }
      }
    }
    const cachePair = sp.get('cache')
    if (cachePair) {
      const sub = isMap(cachePair.value) ? mapPairs(cachePair.value) : null
      if (!sub) err(cachePair.value, `${stageLabel}: "cache" must be a mapping with "key" and "paths".`)
      else {
        for (const [key, pair] of sub) if (key !== 'paths' && key !== 'key') err(pair.key, `${stageLabel}: unknown cache key "${key}". Allowed: key, paths.`)
        const keyPair = sub.get('key')
        const key = keyPair ? scalarValue(keyPair.value) : undefined
        if (typeof key !== 'string' || !key.trim() || key.length > 200) err(keyPair?.value ?? cachePair.value, `${stageLabel}: cache.key must be a non-empty string (max 200 characters).`)
        const paths = globList(sub.get('paths'), cachePair.value, `${stageLabel}: cache.paths`, err)
        if (paths && typeof key === 'string' && key.trim() && key.length <= 200) stage.cache = { key: key.trim(), paths }
      }
    }
    const reportsPair = sp.get('reports')
    if (reportsPair) {
      const sub = isMap(reportsPair.value) ? mapPairs(reportsPair.value) : null
      if (!sub) err(reportsPair.value, `${stageLabel}: "reports" must be a mapping such as { junit: "reports/*.xml" }.`)
      else {
        for (const [key, pair] of sub) if (key !== 'junit') err(pair.key, `${stageLabel}: unknown reports key "${key}". Allowed: junit.`)
        const junitPair = sub.get('junit')
        if (junitPair) {
          const value = scalarValue(junitPair.value)
          if (!validWorkspaceGlob(value)) err(junitPair.value, `${stageLabel}: reports.junit must be a workspace-relative path or glob.`)
          else stage.reports = { junit: value }
        }
      }
    }

    const runnable = type === 'run' || type === 'test' || type === 'build'
    const supplyPairs = SUPPLY_CHAIN_KEYS.filter(key => sp.has(key))
    if (supplyPairs.length) {
      const raw: Record<string, unknown> = { name: stage.name, type }
      for (const key of supplyPairs) {
        const node = sp.get(key)!.value
        raw[key] = isSeq(node) ? node.items.map(scalarValue) : key === 'images' ? [scalarValue(node)] : scalarValue(node)
      }
      const problems = supplyChainStageProblems(raw as unknown as PipelineStage)
      for (const problem of problems) err(sp.get(supplyPairs[0])!.key, problem)
      if (!problems.length) Object.assign(stage, pickSupplyChainFields(raw as unknown as PipelineStage))
    }
    const deployPairs = DEPLOY_KEYS.filter(key => sp.has(key))
    if (deployPairs.length) {
      if (type !== 'deploy') err(sp.get(deployPairs[0])!.key, `${stageLabel}: "${deployPairs[0]}" is only valid on deploy stages.`)
      else {
        const raw: Record<string, unknown> = {}
        for (const key of deployPairs) {
          const node = sp.get(key)!.value
          raw[key] = isMap(node) || isSeq(node) ? (node as { toJSON(): unknown }).toJSON() : scalarValue(node)
        }
        if (raw.set && typeof raw.set === 'object' && !Array.isArray(raw.set)) {
          raw.set = Object.fromEntries(Object.entries(raw.set as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'number' || typeof v === 'boolean' ? String(v) : v]))
        }
        const fields = normalizeDeployFields(raw as DeployStageFields)
        for (const problem of deployDefinitionProblems(fields)) err(sp.get(deployPairs[0])!.value, `${stageLabel}: ${problem}`)
        Object.assign(stage, fields)
      }
    }
    if (runnable && !stage.run) err(item, `${stageLabel}: "${type}" stages need a "run" command.`)
    if (type === 'deploy') {
      if (!stage.environment) err(item, `${stageLabel}: deploy stages must set "environment".`)
      else if (environments && !environments.includes(stage.environment)) {
        err(sp.get('environment')!.value, `${stageLabel}: environment "${stage.environment}" does not exist. Known environments: ${environments.join(', ') || 'none'}.`)
      }
      if (!stage.manifest && !stage.run && !stage.deployTool) err(item, `${stageLabel}: deploy stages need a "manifest" (or deployTool helm/kustomize).`)
    } else if (stage.environment) {
      err(sp.get('environment')!.value, `${stageLabel}: "environment" is only valid on deploy stages.`)
    }
    if (stage.executor === 'kubernetes' && !runnable) err(executorStage!.value, `${stageLabel}: the kubernetes executor is only available for run, test and build stages.`)
    const effective = runnable ? stage.executor ?? executor : undefined
    if (effective === 'kubernetes' && wantsSupplyChain(stage)) {
      err(item, `${stageLabel}: sbom, sign and provenance are not supported with the kubernetes executor yet.`)
    }
    stages.push(stage)
    order.push(stage)
  })

  function expandUsesStage(item: YAMLMap, label: string): StageGroup | null {
    const sp = mapPairs(item)
    for (const [key, pair] of sp) {
      if (!(USES_KEYS as readonly string[]).includes(key)) err(pair.key, `${label}: unknown key "${key}" next to "uses". Allowed: ${USES_KEYS.join(', ')}.`)
    }
    const json = item.toJSON() as Record<string, unknown>
    const explicitName = typeof json.name === 'string' ? json.name.trim() : undefined
    if (json.name !== undefined && (!explicitName || !NAME_RE.test(explicitName))) {
      err(sp.get('name')!.value, `${label}: name must be 1-63 letters, digits, ".", "_" or "-", starting with a letter or digit.`)
      return null
    }
    const loaded = loadTemplate(json.uses, json.with, 'stages', explicitName ? `Stage "${explicitName}"` : label, options)
    if (!loaded.ok) { templateFailed = true; for (const message of loaded.errors) err(sp.get('uses')!.value, message); return null }
    const prefix = explicitName ?? loaded.ref.split('@')[0]
    if (nameNodes.has(prefix)) { err(sp.get('name')?.value ?? item, `Duplicate stage name "${prefix}" (give the "uses" stage a unique "name").`); return null }
    nameNodes.set(prefix, sp.get('name')?.value ?? item)
    const rename = (n: string) => `${prefix}-${n}`
    const group: StageGroup = { group: true, name: prefix, node: item, stages: [] }
    for (const s of loaded.spec.stages) {
      const runnable = s.type === 'run' || s.type === 'test' || s.type === 'build'
      const copy: PipelineStage = { ...s, name: rename(s.name) }
      if (!NAME_RE.test(copy.name)) err(item, `${label}: expanded stage name "${copy.name.slice(0, 80)}" is too long; use a shorter "name".`)
      if (s.dependsOn) copy.dependsOn = s.dependsOn.map(rename)
      if (!copy.runsOn && loaded.spec.runsOn) copy.runsOn = [...loaded.spec.runsOn]
      if (runnable && !copy.executor && loaded.spec.executor) copy.executor = loaded.spec.executor
      group.stages.push(copy)
    }
    const needsPair = sp.get('needs')
    if (needsPair) {
      const raw = isSeq(needsPair.value) ? needsPair.value.items.map(scalarValue) : [scalarValue(needsPair.value)]
      if (raw.some(v => typeof v !== 'string' || !v.trim())) err(needsPair.value, `${label}: "needs" must be a stage name or a list of stage names.`)
      else {
        group.needs = Array.from(new Set(raw.map(v => (v as string).trim())))
        needsNodes.push({ stage: prefix, node: needsPair.value, deps: group.needs })
      }
    }
    templateRefs.push(...loaded.refs)
    warnings.push(...loaded.warnings)
    return group
  }

  let base: PipelineSpec | undefined
  if (extendsPair) {
    const loaded = loadTemplate(scalarValue(extendsPair.value), withPair ? (withPair.value as { toJSON?: () => unknown } | null)?.toJSON?.() ?? scalarValue(withPair.value) : undefined,
      'pipeline', 'extends', options)
    if (!loaded.ok) { templateFailed = true; for (const message of loaded.errors) err(extendsPair.value, message) }
    else {
      base = loaded.spec
      templateRefs.unshift(...loaded.refs)
      warnings.push(...loaded.warnings)
    }
  }
  // Stage-reference checks are meaningless when a template could not be loaded (its stages are unknown).
  if (templateFailed) return { ok: false, errors: errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) }

  const known = new Set(order.map(x => x.name))
  if (base) for (const s of base.stages) known.add(s.name)
  for (const { stage, node, deps } of needsNodes) {
    for (const dep of deps) {
      if (dep === stage) err(node, `Stage "${stage}" cannot need itself.`)
      else if (!known.has(dep)) err(node, `Stage "${stage}" needs unknown stage "${dep}".`)
    }
  }
  const grouped = order.some(x => 'group' in x)
  let finalStages = grouped ? assembleStages(order) : stages
  if (base) finalStages = mergeExtends(base.stages, finalStages)
  if (grouped || base) {
    const seen = new Set<string>()
    for (const s of finalStages) {
      if (seen.has(s.name)) err(nameNodes.get(s.name) ?? root, `Duplicate stage name "${s.name}" after expanding templates.`)
      seen.add(s.name)
    }
  }
  const cycle = findCycle(finalStages)
  if (cycle) err(nameNodes.get(cycle[0]) ?? root, `Stage dependencies form a cycle: ${cycle.join(' -> ')}.`)

  if (errors.length) return { ok: false, errors: errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) }
  const finalRunsOn = runsOn?.length ? runsOn : base?.runsOn
  const finalExecutor = executor ?? base?.executor
  const refs = Array.from(new Set(templateRefs))
  return {
    ok: true, stages: finalStages,
    ...(finalRunsOn?.length ? { runsOn: finalRunsOn } : {}),
    ...(finalExecutor ? { executor: finalExecutor } : {}),
    ...(refs.length ? { templates: refs } : {}),
    ...(warnings.length ? { warnings: Array.from(new Set(warnings)) } : {}),
  }
}

type UiTemplatedPipeline = { stages: PipelineStage[]; extends?: string; extendsWith?: Record<string, unknown>; runsOn?: string[]; executor?: StageExecutor }

/** UI-defined pipeline that uses templates (a `uses` stage or pipeline-level `extends`). */
export function pipelineUsesTemplates(pipeline: Partial<UiTemplatedPipeline>): boolean {
  return !!pipeline.extends || (pipeline.stages ?? []).some(s => typeof s.uses === 'string' && s.uses.trim() !== '')
}

/**
 * Expand a UI-defined pipeline that uses templates by converting it to the YAML document form and running
 * the same parser as repository definitions, so all validation applies to the resolved stages.
 */
export function resolveUiPipeline(pipeline: UiTemplatedPipeline, options: SpecOptions): SpecResult {
  const stages = (pipeline.stages ?? []).map(s => {
    if (typeof s.uses === 'string' && s.uses.trim()) {
      return { name: s.name, uses: s.uses.trim(), ...(s.with && Object.keys(s.with).length ? { with: s.with } : {}), ...(s.dependsOn ? { needs: s.dependsOn } : {}) }
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(s)) {
      if (value === undefined || value === null || value === '') continue
      if (key === 'dependsOn') out.needs = value
      else if ((STAGE_KEYS as readonly string[]).includes(key)) out[key] = value
    }
    return out
  })
  const doc: Record<string, unknown> = { version: 1 }
  if (pipeline.extends) doc.extends = pipeline.extends
  if (pipeline.extends && pipeline.extendsWith && Object.keys(pipeline.extendsWith).length) doc.with = pipeline.extendsWith
  if (stages.length) doc.stages = stages
  return parsePipelineYaml(stringifyYaml(doc), options)
}

/** Validate template fields on UI stages before saving (the template itself is resolved separately). */
export function uiTemplateFieldProblems(stages: PipelineStage[], extendsRef?: unknown, extendsWith?: unknown): string[] {
  const problems: string[] = []
  const isInputs = (v: unknown) => v === undefined || (!!v && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v as object).every(x => ['string', 'number', 'boolean'].includes(typeof x)))
  if (extendsRef !== undefined && extendsRef !== '' && typeof extendsRef !== 'string') problems.push('extends must be a template reference such as base@^1.')
  if (!isInputs(extendsWith)) problems.push('extendsWith must map input names to strings, numbers or booleans.')
  for (const s of stages) {
    if (s.uses !== undefined && (typeof s.uses !== 'string' || !s.uses.trim())) problems.push(`Stage "${s.name}": uses must be a template reference such as node-build@^1.`)
    if (!isInputs(s.with)) problems.push(`Stage "${s.name}": with must map input names to strings, numbers or booleans.`)
  }
  return problems
}

export function formatSpecErrors(errors: SpecError[], path = DEFAULT_DEFINITION_PATH): string {
  return errors.map(e => `${path}${e.line ? `:${e.line}` : ''}: ${e.message}`).join('\n')
}

type EngineFields = Pick<PipelineStage, 'artifacts' | 'cache' | 'reports' | 'runsOn' | 'executor' | 'dependsOn'>

/**
 * Validate engine fields on stages edited through the UI/API (YAML stages are checked by parsePipelineYaml).
 * The pipeline executor no longer restricts anything (Kubernetes stages support artifacts/cache/reports); the
 * parameter is kept for callers.
 */
export function stageEngineProblems(stages: PipelineStage[], pipelineExecutor?: StageExecutor): string[] {
  const problems: string[] = []
  for (const s of stages as (PipelineStage & EngineFields)[]) {
    const label = `Stage "${s.name}"`
    const runnable = s.type === 'run' || s.type === 'test' || s.type === 'build'
    if (s.dependsOn !== undefined && (!Array.isArray(s.dependsOn) || s.dependsOn.some(d => typeof d !== 'string'))) problems.push(`${label}: dependsOn must be a list of stage names.`)
    if (s.runsOn !== undefined && !normalizeLabels(s.runsOn)) problems.push(`${label}: runsOn must be a list of labels.`)
    if (s.executor !== undefined && !EXECUTORS.includes(s.executor)) problems.push(`${label}: executor must be one of: ${EXECUTORS.join(', ')}.`)
    if (s.executor === 'kubernetes' && !runnable) problems.push(`${label}: the kubernetes executor is only available for run, test and build stages.`)
    if (s.artifacts !== undefined) {
      const a = s.artifacts
      if (!a || !Array.isArray(a.paths) || !a.paths.length || a.paths.length > 50 || !a.paths.every(validWorkspaceGlob)
        || (a.expireDays !== undefined && (!Number.isInteger(a.expireDays) || a.expireDays < 1 || a.expireDays > 365))) {
        problems.push(`${label}: artifacts need 1-50 workspace-relative paths and an optional expireDays of 1-365.`)
      }
    }
    if (s.cache !== undefined) {
      const c = s.cache
      if (!c || typeof c.key !== 'string' || !c.key.trim() || c.key.length > 200 || !Array.isArray(c.paths)
        || !c.paths.length || c.paths.length > 50 || !c.paths.every(validWorkspaceGlob)) {
        problems.push(`${label}: cache needs a key and 1-50 workspace-relative paths.`)
      }
    }
    if (s.reports !== undefined && !(s.reports && (s.reports.junit === undefined || validWorkspaceGlob(s.reports.junit)))) {
      problems.push(`${label}: reports.junit must be a workspace-relative path or glob.`)
    }
    const effective = runnable ? s.executor ?? pipelineExecutor : undefined
    problems.push(...supplyChainStageProblems(s))
    if (effective === 'kubernetes' && wantsSupplyChain(s)) {
      problems.push(`${label}: sbom, sign and provenance are not supported with the kubernetes executor yet.`)
    }
  }
  return problems
}

export interface PipelineEngineInput {
  definitionSource?: unknown
  definitionPath?: unknown
  runsOn?: unknown
  executor?: unknown
}

/** Validate pipeline-level engine fields from a create/update request. Only keys present in the input are returned. */
export function pipelineEngineFields(body: PipelineEngineInput):
  { ok: true; fields: { definitionSource?: 'ui' | 'repo'; definitionPath?: string; runsOn?: string[]; executor?: StageExecutor } } | { ok: false; error: string } {
  const fields: { definitionSource?: 'ui' | 'repo'; definitionPath?: string; runsOn?: string[]; executor?: StageExecutor } = {}
  if (body.definitionSource !== undefined) {
    if (body.definitionSource !== 'ui' && body.definitionSource !== 'repo') return { ok: false, error: 'definitionSource must be "ui" or "repo".' }
    fields.definitionSource = body.definitionSource
  }
  if (body.definitionPath !== undefined && body.definitionPath !== '') {
    if (!validDefinitionPath(body.definitionPath)) return { ok: false, error: 'definitionPath must be a repository-relative file path such as .vyncicd.yml.' }
    fields.definitionPath = body.definitionPath
  }
  if (body.runsOn !== undefined) {
    const labels = normalizeLabels(body.runsOn)
    if (!labels) return { ok: false, error: 'runsOn must be a list of labels (letters, digits, ".", "_" or "-").' }
    fields.runsOn = labels
  }
  if (body.executor !== undefined && body.executor !== '') {
    if (!EXECUTORS.includes(body.executor as StageExecutor)) return { ok: false, error: `executor must be one of: ${EXECUTORS.join(', ')}.` }
    fields.executor = body.executor as StageExecutor
  }
  return { ok: true, fields }
}

function mapPairs(map: YAMLMap): Map<string, Pair> {
  const out = new Map<string, Pair>()
  for (const pair of map.items as Pair[]) {
    const key = scalarValue(pair.key)
    out.set(String(key), pair)
  }
  return out
}

function scalarValue(node: unknown): unknown {
  return isScalar(node) ? node.value : node === null || node === undefined ? undefined : node
}

function globList(pair: Pair | undefined, parent: unknown, label: string, err: (node: unknown, message: string) => void): string[] | null {
  if (!pair) { err(parent, `${label} is required.`); return null }
  const values = isSeq(pair.value) ? pair.value.items.map(scalarValue) : [scalarValue(pair.value)]
  if (!values.length || values.length > 50 || values.some(v => !validWorkspaceGlob(v))) {
    err(pair.value ?? pair.key, `${label} must be 1-50 workspace-relative paths or globs (no "..", no absolute paths).`)
    return null
  }
  return values as string[]
}

/** Example shown in the UI and docs. */
export const PIPELINE_YAML_EXAMPLE = `version: 1
runsOn: [linux]            # optional: runner labels required for this pipeline
stages:
  - name: install
    type: build
    run: npm ci
    cache:
      key: npm-{{hashFiles('package-lock.json')}}
      paths: [node_modules]
  - name: lint
    run: npm run lint
    needs: [install]
  - name: test
    type: test
    run: npm test -- --reporter=junit --output=reports/junit.xml
    needs: [install]
    reports:
      junit: reports/*.xml
  - name: build
    type: build
    run: npm run build
    needs: [lint, test]
    artifacts:
      paths: [dist/**]
      expireDays: 14
  - name: deploy-dev
    type: deploy
    environment: dev
    needs: [build]
    manifest: |
      apiVersion: v1
      kind: ConfigMap
      metadata: { name: demo, namespace: demo }
      data: { image: "\${IMAGE}" }
`
