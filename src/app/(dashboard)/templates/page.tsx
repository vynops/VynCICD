'use client'

import useSWR from 'swr'
import { useState } from 'react'
import { LayoutTemplate, Plus, Archive, ArchiveRestore, ChevronDown, ChevronRight } from 'lucide-react'
import { fetchJson } from '@/lib/fetch-json'
import { cn, timeAgo } from '@/lib/utils'
import { compareSemver, type PipelineTemplate, type TemplateKind } from '@/lib/template-spec'

const STAGES_EXAMPLE = `stages:
  - name: install
    type: build
    run: npm ci
  - name: test
    type: test
    run: npm run \${{ inputs.testScript }}
    needs: [install]
`
const INPUTS_EXAMPLE = `[{ "name": "testScript", "type": "string", "default": "test" }]`

interface PublishForm { name: string; kind: TemplateKind; description: string; version: string; body: string; inputs: string; changelog: string }
const EMPTY_FORM: PublishForm = { name: '', kind: 'stages', description: '', version: '1.0.0', body: STAGES_EXAMPLE, inputs: INPUTS_EXAMPLE, changelog: '' }

function nextVersion(t: PipelineTemplate): string {
  const latest = t.versions.map(v => v.version).sort(compareSemver).pop() ?? '0.0.0'
  const [major, minor] = latest.split('.').map(Number)
  return `${major}.${minor + 1}.0`
}

export default function TemplatesPage() {
  const { data, error, mutate } = useSWR<PipelineTemplate[]>('/api/templates', fetchJson)
  const [form, setForm] = useState<PublishForm | null>(null)
  const [existing, setExisting] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const templates = data ?? []

  const startNew = () => { setExisting(false); setForm({ ...EMPTY_FORM }); setMessage('') }
  const startVersion = (t: PipelineTemplate) => {
    const latest = [...t.versions].sort((a, b) => compareSemver(a.version, b.version)).pop()
    setExisting(true)
    setForm({ name: t.name, kind: t.kind, description: t.description, version: nextVersion(t), body: latest?.body ?? '',
      inputs: JSON.stringify(latest?.inputs ?? [], null, 2), changelog: '' })
    setMessage('')
  }

  const publish = async () => {
    if (!form) return
    let inputs: unknown
    try { inputs = form.inputs.trim() ? JSON.parse(form.inputs) : [] } catch {
      setMessage('Inputs must be a JSON list such as [{ "name": "node", "type": "string", "required": true }].')
      return
    }
    setBusy(true)
    setMessage('')
    try {
      await fetchJson('/api/templates', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: form.name.trim(), kind: form.kind, description: form.description, version: form.version.trim(), body: form.body, inputs, changelog: form.changelog }),
      })
      setForm(null)
      await mutate()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Template could not be published.')
    } finally { setBusy(false) }
  }

  const deprecate = async (t: PipelineTemplate, version: string | undefined, deprecated: boolean) => {
    const label = version ? `${t.name}@${version}` : t.name
    if (deprecated && !confirm(`Deprecate ${label}? Version ranges stop resolving to deprecated versions; exact pins keep working with a warning.`)) return
    setMessage('')
    try {
      await fetchJson(`/api/templates/${encodeURIComponent(t.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deprecated, ...(version ? { version } : {}) }),
      })
      await mutate()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Template could not be updated.')
    }
  }

  const input = 'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-blue-500 focus:outline-none'

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <p className="text-xs text-slate-500 flex-1">
          Templates are shared stage lists or whole pipelines. Reference them from <span className="font-mono">.vyncicd.yml</span> or a UI
          pipeline with <span className="font-mono">uses: name@^1.2</span> (stage entry) or <span className="font-mono">extends: name@1.0.0</span>,
          passing inputs with <span className="font-mono">with:</span>. Published versions are immutable; publish a new version to change one.
        </p>
        <button onClick={startNew} className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500">
          <Plus className="w-3.5 h-3.5" /> New template
        </button>
      </div>
      {error && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">Templates could not be loaded.</div>}
      {message && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400 whitespace-pre-wrap">{message}</div>}

      {form && (
        <div className="rounded-xl border border-slate-800 bg-[#0d1117] p-4 space-y-3">
          <div className="text-sm font-semibold text-white">{existing ? `Publish a new version of ${form.name}` : 'New template'}</div>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="text-[11px] text-slate-400 space-y-1">Name
              <input className={input} value={form.name} disabled={existing} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="node-build" />
            </label>
            <label className="text-[11px] text-slate-400 space-y-1">Kind
              <select className={input} value={form.kind} disabled={existing} onChange={e => setForm({ ...form, kind: e.target.value as TemplateKind })}>
                <option value="stages">stages (used with uses:)</option>
                <option value="pipeline">pipeline (used with extends:)</option>
              </select>
            </label>
            <label className="text-[11px] text-slate-400 space-y-1">Version
              <input className={input} value={form.version} onChange={e => setForm({ ...form, version: e.target.value })} placeholder="1.0.0" />
            </label>
          </div>
          <label className="block text-[11px] text-slate-400 space-y-1">Description
            <input className={input} value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} />
          </label>
          <label className="block text-[11px] text-slate-400 space-y-1">Body (YAML, <span className="font-mono">{'${{ inputs.name }}'}</span> in string values)
            <textarea className={cn(input, 'font-mono h-56')} value={form.body} onChange={e => setForm({ ...form, body: e.target.value })} spellCheck={false} />
          </label>
          <label className="block text-[11px] text-slate-400 space-y-1">Inputs (JSON list of {'{ name, type: string|number|boolean, required?, default?, description? }'})
            <textarea className={cn(input, 'font-mono h-24')} value={form.inputs} onChange={e => setForm({ ...form, inputs: e.target.value })} spellCheck={false} />
          </label>
          <label className="block text-[11px] text-slate-400 space-y-1">Changelog (optional)
            <input className={input} value={form.changelog} onChange={e => setForm({ ...form, changelog: e.target.value })} />
          </label>
          <div className="flex gap-2">
            <button onClick={publish} disabled={busy} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50">
              {busy ? 'Publishing…' : 'Publish version'}
            </button>
            <button onClick={() => setForm(null)} className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800">Cancel</button>
          </div>
        </div>
      )}

      {data && templates.length === 0 && !form && (
        <div className="rounded-xl border border-slate-800 bg-[#0d1117] p-6 text-center text-xs text-slate-500">No templates published yet.</div>
      )}
      <div className="space-y-2">
        {templates.map(t => {
          const versions = [...t.versions].sort((a, b) => compareSemver(b.version, a.version))
          const expanded = open === t.id
          return (
            <div key={t.id} className="rounded-xl border border-slate-800 bg-[#0d1117]">
              <div className="flex items-center gap-2 p-3">
                <button onClick={() => setOpen(expanded ? null : t.id)} aria-label={`Toggle ${t.name}`} className="text-slate-500 hover:text-white">
                  {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                </button>
                <LayoutTemplate className="w-4 h-4 text-slate-400" />
                <span className="text-sm font-semibold text-white">{t.name}</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800/60 text-slate-300">{t.kind}</span>
                <span className="text-[11px] text-slate-500">latest {versions[0]?.version ?? '-'} · {versions.length} version{versions.length === 1 ? '' : 's'}</span>
                {t.deprecated && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border text-amber-400 bg-amber-500/10 border-amber-500/20">deprecated</span>}
                <span className="flex-1 truncate text-[11px] text-slate-500">{t.description}</span>
                <button onClick={() => startVersion(t)} className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800">New version</button>
                <button onClick={() => deprecate(t, undefined, !t.deprecated)} aria-label={t.deprecated ? `Restore ${t.name}` : `Deprecate ${t.name}`}
                  className="text-slate-500 hover:text-amber-400">
                  {t.deprecated ? <ArchiveRestore className="w-3.5 h-3.5" /> : <Archive className="w-3.5 h-3.5" />}
                </button>
              </div>
              {expanded && (
                <div className="border-t border-slate-800 divide-y divide-slate-800">
                  {versions.map(v => (
                    <div key={v.version} className="p-3 space-y-2">
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="font-mono text-slate-200">{t.name}@{v.version}</span>
                        {v.deprecated && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded border text-amber-400 bg-amber-500/10 border-amber-500/20">deprecated</span>}
                        <span className="flex-1 text-slate-500">published {timeAgo(v.publishedAt)} by {v.publishedBy}{v.changelog ? ` — ${v.changelog}` : ''}</span>
                        <button onClick={() => deprecate(t, v.version, !v.deprecated)} className="text-slate-400 hover:text-amber-400">
                          {v.deprecated ? 'Restore' : 'Deprecate'}
                        </button>
                      </div>
                      {v.inputs.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {v.inputs.map(i => (
                            <span key={i.name} className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800/60 text-slate-300" title={i.description}>
                              {i.name}: {i.type}{i.required ? ' (required)' : ''}{i.default !== undefined ? ` = ${String(i.default)}` : ''}
                            </span>
                          ))}
                        </div>
                      )}
                      <pre className="max-h-64 overflow-auto rounded bg-black/40 p-2 text-[11px] text-slate-300">{v.body}</pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
