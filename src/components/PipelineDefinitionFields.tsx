'use client'

import { useState } from 'react'
import { cn } from '@/lib/utils'
import type { PipelineStage } from '@/lib/data-store'
import { DEFAULT_DEFINITION_PATH, PIPELINE_YAML_EXAMPLE, type SpecError } from '@/lib/pipeline-spec'

export interface EngineFormState {
  definitionSource: 'ui' | 'repo'
  definitionPath: string
  runsOn: string
  executor: '' | 'shell' | 'kubernetes'
}

export const EMPTY_ENGINE_FORM: EngineFormState = { definitionSource: 'ui', definitionPath: DEFAULT_DEFINITION_PATH, runsOn: '', executor: '' }

interface PreviewResult {
  ok: boolean
  path?: string
  ref?: string
  sha?: string
  stages?: PipelineStage[]
  runsOn?: string[]
  error?: string
  errors?: SpecError[]
}

const input = 'w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500'

/** Pipeline-as-code settings in the pipeline editor: definition source, file path, runner labels and repository preview. */
export function PipelineDefinitionFields({ value, onChange, repoId, branch }: {
  value: EngineFormState
  onChange: (next: EngineFormState) => void
  repoId: string
  branch: string
}) {
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [showExample, setShowExample] = useState(false)

  async function previewFromRepo() {
    if (!repoId || !branch.trim()) { setPreview({ ok: false, error: 'Select a repository and branch first.' }); return }
    setLoading(true); setPreview(null)
    try {
      const res = await fetch('/api/pipelines/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoId, branch: branch.trim(), path: value.definitionPath.trim() || DEFAULT_DEFINITION_PATH }),
      })
      const data = await res.json().catch(() => ({}))
      setPreview(res.ok ? data : { ok: false, error: data.error ?? `Preview failed (${res.status}).` })
    } catch {
      setPreview({ ok: false, error: 'Network error while loading the pipeline file.' })
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-slate-400">Stage definition</span>
        {(['ui', 'repo'] as const).map(source => (
          <button
            key={source}
            type="button"
            onClick={() => onChange({ ...value, definitionSource: source })}
            className={cn('text-[11px] px-2.5 py-1 rounded-lg border', value.definitionSource === source
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white')}
          >
            {source === 'ui' ? 'Edit here' : 'From repository file'}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-[11px] text-slate-400 mb-1">Runner labels (runsOn, comma separated)</label>
          <input className={input} placeholder="linux, docker" value={value.runsOn} onChange={e => onChange({ ...value, runsOn: e.target.value })} />
        </div>
        <div>
          <label className="block text-[11px] text-slate-400 mb-1">Default executor</label>
          <select className={input} value={value.executor} onChange={e => onChange({ ...value, executor: e.target.value as EngineFormState['executor'] })}>
            <option value="">Runner shell (default)</option>
            <option value="kubernetes">Kubernetes build pod</option>
          </select>
        </div>
      </div>

      {value.definitionSource === 'repo' && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-3 space-y-3">
          <p className="text-[11px] text-slate-500">
            Stages are read from this file at the exact commit of each run. A missing or invalid file fails the run;
            approval gates still come from environment protection and manual stages.
          </p>
          <div className="flex gap-2">
            <input className={cn(input, 'font-mono')} placeholder={DEFAULT_DEFINITION_PATH} value={value.definitionPath}
              onChange={e => onChange({ ...value, definitionPath: e.target.value })} />
            <button type="button" onClick={previewFromRepo} disabled={loading}
              className="shrink-0 text-[11px] px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 hover:text-white disabled:opacity-50">
              {loading ? 'Loading…' : 'Preview from repo'}
            </button>
          </div>
          {preview && (
            preview.ok ? (
              <div className="space-y-1.5">
                <div className="text-[11px] text-emerald-400">
                  {preview.path} is valid at {preview.sha?.slice(0, 10) ?? preview.ref} — {preview.stages?.length ?? 0} stage(s)
                  {preview.runsOn?.length ? ` · runsOn: ${preview.runsOn.join(', ')}` : ''}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {preview.stages?.map(s => (
                    <div key={s.name} className="bg-slate-800 border border-slate-700/60 rounded-lg px-2 py-1 text-[11px]">
                      <span className="text-white font-medium">{s.name}</span>
                      <span className="text-slate-500"> · {s.type}{s.environment ? ` → ${s.environment}` : ''}</span>
                      {s.dependsOn?.length ? <span className="text-slate-500"> · needs {s.dependsOn.join(', ')}</span> : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-[11px] text-red-400 space-y-0.5">
                {preview.errors?.length
                  ? preview.errors.map((e, i) => <div key={i} className="font-mono">{e.line ? `line ${e.line}: ` : ''}{e.message}</div>)
                  : <div className="whitespace-pre-wrap">{preview.error}</div>}
              </div>
            )
          )}
          <button type="button" onClick={() => setShowExample(v => !v)} className="text-[11px] text-emerald-400 hover:text-emerald-300">
            {showExample ? 'Hide' : 'Show'} YAML reference
          </button>
          {showExample && (
            <pre className="text-[10px] leading-relaxed font-mono bg-black/40 border border-slate-800 rounded-lg p-3 text-slate-300 overflow-x-auto">{PIPELINE_YAML_EXAMPLE}</pre>
          )}
        </div>
      )}
    </div>
  )
}
