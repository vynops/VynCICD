// Reusable pipeline templates: versions, references (`name@^1.2`) and typed inputs. Pure and client-safe.

export type TemplateKind = 'stages' | 'pipeline'
export type TemplateInputType = 'string' | 'number' | 'boolean'
export type InputValue = string | number | boolean

export interface TemplateInput {
  name: string
  type: TemplateInputType
  required?: boolean
  default?: InputValue
  description?: string
}

export interface TemplateVersion {
  version: string            // semver MAJOR.MINOR.PATCH; immutable once published
  body: string               // YAML: `stages:` list (kind stages) or a whole pipeline file (kind pipeline)
  inputs: TemplateInput[]
  changelog?: string
  publishedAt: string
  publishedBy: string
  deprecated?: boolean
  deprecationMessage?: string
}

export interface PipelineTemplate {
  id: string
  name: string
  description: string
  kind: TemplateKind
  versions: TemplateVersion[]
  deprecated?: boolean
  deprecationMessage?: string
  /** Teams whose members (and admins) may publish or deprecate versions. */
  ownerTeams?: string[]
  /** User who created the template; manages it while it has no owner teams. */
  createdById?: string
  createdAt: string
  updatedAt: string
}

export const TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/
export const INPUT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/
export const MAX_TEMPLATE_DEPTH = 3
export const MAX_TEMPLATE_BYTES = 128 * 1024
const SEMVER_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const RANGE_RE = /^([\^~]?)(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:\.(0|[1-9]\d{0,5}))?$/
const INPUT_TYPES: TemplateInputType[] = ['string', 'number', 'boolean']
/** `${{ inputs.name }}` — the only expression templates support. */
export const INPUT_EXPR_RE = /\$\{\{\s*([^}]*?)\s*\}\}/g

export type Semver = [number, number, number]

export function parseSemver(value: unknown): Semver | null {
  if (typeof value !== 'string') return null
  const m = SEMVER_RE.exec(value.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a) ?? [0, 0, 0]
  const y = parseSemver(b) ?? [0, 0, 0]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** Range check for exact (`1.2.3`), caret (`^1.2`, `^1`), tilde (`~1.2.3`) and partial (`1`, `1.2`) specs. */
export function versionMatches(range: string, version: string): boolean {
  const v = parseSemver(version)
  const m = RANGE_RE.exec(range.trim())
  if (!v || !m) return false
  const op = m[1]
  const major = Number(m[2])
  const minor = m[3] === undefined ? undefined : Number(m[3])
  const patch = m[4] === undefined ? undefined : Number(m[4])
  const lower: Semver = [major, minor ?? 0, patch ?? 0]
  const cmp = (a: Semver, b: Semver) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  if (cmp(v, lower) < 0) return false
  if (op === '^') {
    if (major > 0 || minor === undefined) return v[0] === major
    if (minor > 0 || patch === undefined) return v[0] === 0 && v[1] === minor
    return v[0] === 0 && v[1] === 0 && v[2] === patch
  }
  if (op === '~') return v[0] === major && (minor === undefined || v[1] === minor)
  if (minor === undefined) return v[0] === major
  if (patch === undefined) return v[0] === major && v[1] === minor
  return v[0] === major && v[1] === minor && v[2] === patch
}

export function validVersionSpec(spec: string): boolean {
  return spec === 'latest' || RANGE_RE.test(spec)
}

/** `name@spec` → parts, or an error message. */
export function parseTemplateRef(ref: unknown): { name: string; spec: string } | { error: string } {
  if (typeof ref !== 'string' || !ref.trim()) return { error: 'uses must be "<template>@<version>", e.g. node-build@^1.2.' }
  const [name, spec, ...rest] = ref.trim().split('@')
  if (rest.length || spec === undefined || !spec) return { error: `Template reference "${ref.slice(0, 80)}" must be "<template>@<version>", e.g. node-build@^1.2.` }
  if (!TEMPLATE_NAME_RE.test(name)) return { error: `Invalid template name "${name.slice(0, 80)}".` }
  if (!validVersionSpec(spec)) return { error: `Invalid version "${spec.slice(0, 40)}" in "${ref.slice(0, 80)}" (use 1.2.3, ^1.2, ~1.2.3 or latest).` }
  return { name, spec }
}

export type ResolvedTemplate = { ok: true; template: PipelineTemplate; version: TemplateVersion; ref: string; warning?: string }
  | { ok: false; error: string }

/**
 * Pick the highest published version satisfying the spec. Ranges and `latest` skip deprecated versions;
 * an exact pin still resolves a deprecated version (reproducible builds) with a warning.
 */
export function resolveTemplateRef(templates: PipelineTemplate[], ref: unknown): ResolvedTemplate {
  const parsed = parseTemplateRef(ref)
  if ('error' in parsed) return { ok: false, error: parsed.error }
  const template = templates.find(t => t.name === parsed.name)
  if (!template) return { ok: false, error: `Unknown template "${parsed.name}".` }
  const exact = parseSemver(parsed.spec)
  const candidates = template.versions
    .filter(v => parsed.spec === 'latest' || versionMatches(parsed.spec, v.version))
    .filter(v => exact || !v.deprecated)
    .sort((a, b) => compareSemver(b.version, a.version))
  const version = candidates[0]
  if (!version) {
    const known = template.versions.map(v => v.version).sort(compareSemver).join(', ') || 'none'
    return { ok: false, error: `Template "${parsed.name}" has no published version matching "${parsed.spec}" (published: ${known}).` }
  }
  const warning = version.deprecated || template.deprecated
    ? `Template ${template.name}@${version.version} is deprecated${version.deprecationMessage || template.deprecationMessage ? `: ${version.deprecationMessage || template.deprecationMessage}` : '.'}`
    : undefined
  return { ok: true, template, version, ref: `${template.name}@${version.version}`, ...(warning ? { warning } : {}) }
}

/** Validate input declarations from the API. */
export function normalizeTemplateInputs(value: unknown): { ok: true; inputs: TemplateInput[] } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, inputs: [] }
  if (!Array.isArray(value) || value.length > 50) return { ok: false, error: 'inputs must be a list of at most 50 input declarations.' }
  const inputs: TemplateInput[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Each input must be an object with name and type.' }
    const r = raw as Record<string, unknown>
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    if (!INPUT_NAME_RE.test(name)) return { ok: false, error: `Input name "${String(r.name ?? '').slice(0, 40)}" must start with a letter or "_" and contain letters, digits, "_" or "-".` }
    if (inputs.some(i => i.name === name)) return { ok: false, error: `Duplicate input "${name}".` }
    const type = (r.type ?? 'string') as TemplateInputType
    if (!INPUT_TYPES.includes(type)) return { ok: false, error: `Input "${name}": type must be one of ${INPUT_TYPES.join(', ')}.` }
    const input: TemplateInput = { name, type }
    if (r.required !== undefined) {
      if (typeof r.required !== 'boolean') return { ok: false, error: `Input "${name}": required must be true or false.` }
      if (r.required) input.required = true
    }
    if (r.default !== undefined && r.default !== null && r.default !== '') {
      const value = coerceInput(type, r.default)
      if (value === undefined) return { ok: false, error: `Input "${name}": default must be a ${type}.` }
      input.default = value
    }
    if (typeof r.description === 'string' && r.description.trim()) input.description = r.description.trim().slice(0, 300)
    inputs.push(input)
  }
  return { ok: true, inputs }
}

/** Value of the declared type, or undefined. Strings from forms are accepted for numbers/booleans. */
function coerceInput(type: TemplateInputType, value: unknown): InputValue | undefined {
  if (type === 'string') return typeof value === 'string' ? value : undefined
  if (type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value)
    return undefined
  }
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 'false') return value === 'true'
  return undefined
}

/** Check `with:` values against the declarations; returns the full input map (defaults applied). */
export function resolveInputs(declared: TemplateInput[], given: unknown, label: string):
  { ok: true; values: Record<string, InputValue> } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (given !== undefined && given !== null && (typeof given !== 'object' || Array.isArray(given))) {
    return { ok: false, errors: [`${label}: "with" must be a mapping of input names to values.`] }
  }
  const provided = (given ?? {}) as Record<string, unknown>
  const values: Record<string, InputValue> = {}
  for (const key of Object.keys(provided)) {
    if (!declared.some(d => d.name === key)) errors.push(`${label}: unknown input "${key}". Declared inputs: ${declared.map(d => d.name).join(', ') || 'none'}.`)
  }
  for (const d of declared) {
    const raw = provided[d.name]
    if (raw === undefined || raw === null) {
      if (d.default !== undefined) values[d.name] = d.default
      else if (d.required) errors.push(`${label}: input "${d.name}" is required.`)
      continue
    }
    const value = coerceInput(d.type, raw)
    if (value === undefined) errors.push(`${label}: input "${d.name}" must be a ${d.type}.`)
    else values[d.name] = value
  }
  return errors.length ? { ok: false, errors } : { ok: true, values }
}

/**
 * Replace `${{ inputs.x }}` inside string values only (keys and non-string values are left alone), so
 * inputs can never inject YAML structure. Unknown inputs or other expressions are reported.
 */
export function substituteInputs(value: unknown, inputs: Record<string, InputValue>, declared: string[], errors: string[]): unknown {
  if (typeof value === 'string') {
    return value.replace(INPUT_EXPR_RE, (whole, expr: string) => {
      const m = /^inputs\.([A-Za-z_][A-Za-z0-9_-]*)$/.exec(expr)
      if (!m) { errors.push(`Unsupported expression "${whole.slice(0, 60)}" (only \${{ inputs.<name> }} is allowed).`); return whole }
      if (!declared.includes(m[1])) { errors.push(`Expression "${whole}" refers to undeclared input "${m[1]}".`); return whole }
      const v = inputs[m[1]]
      return v === undefined ? '' : String(v)
    })
  }
  if (Array.isArray(value)) return value.map(v => substituteInputs(v, inputs, declared, errors))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, substituteInputs(v, inputs, declared, errors)]))
  }
  return value
}

/** `key=value, key2=value2` (UI form) ↔ input map. Values stay strings; the server coerces them to the declared type. */
export function parseTemplateInputs(text: string): Record<string, string> | undefined {
  const entries = text.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const eq = part.indexOf('=')
    return eq > 0 ? [part.slice(0, eq).trim(), part.slice(eq + 1).trim()] as const : null
  }).filter((e): e is readonly [string, string] => !!e && !!e[0])
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function formatTemplateInputs(values: Record<string, unknown> | undefined): string {
  return Object.entries(values ?? {}).map(([k, v]) => `${k}=${String(v)}`).join(', ')
}

/** Placeholder values used to validate a template body at publish time. */
export function sampleInputs(declared: TemplateInput[]): Record<string, InputValue> {
  return Object.fromEntries(declared.map(d => [d.name, d.default ?? (d.type === 'number' ? 1 : d.type === 'boolean' ? true : 'sample')]))
}
