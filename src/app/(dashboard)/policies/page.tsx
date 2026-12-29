'use client'

import useSWR from 'swr'
import { useEffect, useState } from 'react'
import { Loader2, Plus, Save, Scale, Trash2 } from 'lucide-react'
import { fetchJson, fetchList } from '@/lib/fetch-json'
import type { Environment } from '@/lib/data-store'
import { describeWindows, MAX_SEVERITIES, parseWindowsText, type EnvironmentPolicy, type MaxSeverity, type PolicyConfig } from '@/lib/policy'

interface EnvForm {
  name: string
  requireSignedImages: boolean
  requireProvenance: boolean
  requireSbom: boolean
  maxSeverity: MaxSeverity | ''
  allowedRegistries: string
  allowedBranches: string
  deployWindows: string
}

const INPUT = 'w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500/50 disabled:opacity-60'

function toForm(name: string, p: EnvironmentPolicy = {}): EnvForm {
  return {
    name,
    requireSignedImages: p.requireSignedImages === true,
    requireProvenance: p.requireProvenance === true,
    requireSbom: p.requireSbom === true,
    maxSeverity: p.maxSeverity ?? '',
    allowedRegistries: (p.allowedRegistries ?? []).join('\n'),
    allowedBranches: (p.allowedBranches ?? []).join('\n'),
    deployWindows: (p.deployWindows ?? []).map(w => describeWindows([w])).join('\n'),
  }
}

function lines(text: string): string[] {
  return text.split(/[\n,]/).map(v => v.trim()).filter(Boolean)
}

export default function PoliciesPage() {
  const { data: me } = useSWR<{ role: string }>('/api/auth/me', fetchJson)
  const { data: config, mutate, error: loadError } = useSWR<PolicyConfig & { opaTokenConfigured?: boolean }>('/api/policies', fetchJson)
  const { data: environments = [] } = useSWR<Environment[]>('/api/environments', fetchList)
  const isAdmin = me?.role === 'admin'
  const [forms, setForms] = useState<EnvForm[]>([])
  const [opaUrl, setOpaUrl] = useState('')
  const [opaPackage, setOpaPackage] = useState('vyncicd/deploy')
  const [opaTimeout, setOpaTimeout] = useState('3000')
  const [adding, setAdding] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!config) return
    setForms(Object.entries(config.environments ?? {}).map(([name, p]) => toForm(name, p)))
    setOpaUrl(config.opa?.url ?? '')
    setOpaPackage(config.opa?.packagePath ?? 'vyncicd/deploy')
    setOpaTimeout(String(config.opa?.timeoutMs ?? 3000))
  }, [config])

  function update(i: number, patch: Partial<EnvForm>) {
    setForms(prev => prev.map((f, idx) => idx === i ? { ...f, ...patch } : f))
    setSaved(false)
  }

  async function save() {
    setError('')
    setSaved(false)
    const envs: Record<string, EnvironmentPolicy> = {}
    for (const f of forms) {
      const windows = parseWindowsText(f.deployWindows)
      if ('error' in windows) { setError(`${f.name}: ${windows.error}`); return }
      envs[f.name] = {
        requireSignedImages: f.requireSignedImages,
        requireProvenance: f.requireProvenance,
        requireSbom: f.requireSbom,
        ...(f.maxSeverity ? { maxSeverity: f.maxSeverity } : {}),
        allowedRegistries: lines(f.allowedRegistries),
        allowedBranches: lines(f.allowedBranches),
        deployWindows: windows.value,
      }
    }
    setSaving(true)
    try {
      await fetchJson('/api/policies', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environments: envs,
          opa: opaUrl.trim() ? { url: opaUrl.trim(), packagePath: opaPackage.trim(), timeoutMs: Number(opaTimeout) } : null,
        }),
      })
      await mutate()
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save policies.')
    } finally {
      setSaving(false)
    }
  }

  const unused = environments.filter(e => !forms.some(f => f.name === e.name))
  if (loadError) return <div className="p-6 text-xs text-red-400">{loadError.message}</div>
  if (!config) return <div className="p-6 text-xs text-slate-500 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading policies…</div>

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-800 bg-[#111827] p-4 text-xs text-slate-400 space-y-1">
        <div className="flex items-center gap-2 text-white font-semibold"><Scale className="w-4 h-4 text-emerald-400" /> How deploy policies work</div>
        <p>Every deploy stage is checked by the server when it asks to start (after approval gates). A denied deploy fails the stage with the reasons in its log; runners, repository files and webhooks cannot skip it. Every decision is written to the audit log.</p>
        <p>Rules use the supply-chain records of the images being deployed (built with <code className="text-slate-300">sbom</code>/<code className="text-slate-300">sign</code>/<code className="text-slate-300">provenance</code>), security scans of the run or commit, the source branch and the time in the Settings timezone.</p>
        {config.updatedAt && <p className="text-slate-600">Last changed {new Date(config.updatedAt).toLocaleString()} by {config.updatedBy}</p>}
      </div>

      {error && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{error}</div>}
      {saved && <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 p-3 text-xs text-emerald-400">Policies saved.</div>}

      {forms.length === 0 && <div className="text-xs text-slate-500">No environment policies yet.</div>}
      {forms.map((f, i) => (
        <div key={f.name} className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">{f.name}</h3>
            {isAdmin && (
              <button type="button" onClick={() => { setForms(prev => prev.filter((_, idx) => idx !== i)); setSaved(false) }} className="text-slate-500 hover:text-red-400" title="Remove policy">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-4 text-xs text-slate-300">
            {([['requireSignedImages', 'Require signed images'], ['requireProvenance', 'Require provenance'], ['requireSbom', 'Require SBOM']] as const).map(([key, label]) => (
              <label key={key} className="flex items-center gap-2">
                <input type="checkbox" disabled={!isAdmin} checked={f[key]} onChange={e => update(i, { [key]: e.target.checked })} />
                {label}
              </label>
            ))}
            <label className="flex items-center gap-2">
              Max vulnerability severity
              <select disabled={!isAdmin} value={f.maxSeverity} onChange={e => update(i, { maxSeverity: e.target.value as MaxSeverity | '' })}
                className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-white">
                <option value="">no limit</option>
                {MAX_SEVERITIES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="text-[11px] text-slate-400 block mb-1">Allowed registries <span className="text-slate-600">(host, repo prefix or glob; one per line)</span></label>
              <textarea rows={3} disabled={!isAdmin} className={INPUT} value={f.allowedRegistries} onChange={e => update(i, { allowedRegistries: e.target.value })} placeholder={'registry.example.com\nghcr.io/acme/*'} />
            </div>
            <div>
              <label className="text-[11px] text-slate-400 block mb-1">Allowed source branches <span className="text-slate-600">(globs, !negation)</span></label>
              <textarea rows={3} disabled={!isAdmin} className={INPUT} value={f.allowedBranches} onChange={e => update(i, { allowedBranches: e.target.value })} placeholder={'main\nrelease/*'} />
            </div>
            <div>
              <label className="text-[11px] text-slate-400 block mb-1">Deploy windows <span className="text-slate-600">(Settings timezone)</span></label>
              <textarea rows={3} disabled={!isAdmin} className={INPUT} value={f.deployWindows} onChange={e => update(i, { deployWindows: e.target.value })} placeholder={'mon-thu 09:00-17:00\nfri 09:00-12:00'} />
            </div>
          </div>
        </div>
      ))}

      {isAdmin && unused.length > 0 && (
        <div className="flex items-center gap-2">
          <select value={adding} onChange={e => setAdding(e.target.value)} className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white">
            <option value="">— add a policy for an environment —</option>
            {unused.map(e => <option key={e.id} value={e.name}>{e.name}</option>)}
          </select>
          <button type="button" disabled={!adding} onClick={() => { setForms(prev => [...prev, toForm(adding)]); setAdding(''); setSaved(false) }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-emerald-500/50 disabled:opacity-50">
            <Plus className="w-3.5 h-3.5" /> Add
          </button>
        </div>
      )}

      <div className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-3">
        <h3 className="text-sm font-bold text-white">Open Policy Agent (optional)</h3>
        <p className="text-xs text-slate-500">When set, VynCICD POSTs the deploy input to <code className="text-slate-300">&lt;url&gt;/v1/data/&lt;package&gt;</code> and requires <code className="text-slate-300">allow == true</code> with no <code className="text-slate-300">deny</code> reasons. Errors and timeouts deny the deploy. Bearer token: env <code className="text-slate-300">VYNCICD_OPA_TOKEN</code> ({config.opaTokenConfigured ? 'set' : 'not set'}).</p>
        <div className="grid gap-3 md:grid-cols-3">
          <input disabled={!isAdmin} className={INPUT} value={opaUrl} onChange={e => { setOpaUrl(e.target.value); setSaved(false) }} placeholder="http://opa:8181 (empty = off)" />
          <input disabled={!isAdmin} className={INPUT} value={opaPackage} onChange={e => { setOpaPackage(e.target.value); setSaved(false) }} placeholder="vyncicd/deploy" />
          <input disabled={!isAdmin} className={INPUT} value={opaTimeout} onChange={e => { setOpaTimeout(e.target.value); setSaved(false) }} placeholder="timeout ms (3000)" />
        </div>
      </div>

      {isAdmin ? (
        <button type="button" onClick={save} disabled={saving}
          className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save policies
        </button>
      ) : (
        <p className="text-xs text-slate-500">Only admins can change deploy policies.</p>
      )}
    </div>
  )
}
