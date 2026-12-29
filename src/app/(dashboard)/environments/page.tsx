'use client'

import useSWR from 'swr'
import { useState } from 'react'
import { Layers, Lock, Plus, Trash2, X, Loader2, ExternalLink, Server, RefreshCw, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { timeAgo, cn } from '@/lib/utils'
import { fetchList } from '@/lib/fetch-json'
import type { Cluster, Deployment, Environment, EnvType } from '@/lib/data-store'
import SecretsPanel from '@/components/SecretsPanel'
import TeamPicker from '@/components/team/TeamPicker'

type EnvironmentView = Environment & { deployReady?: boolean; deployProblem?: string }
type ClusterView = Cluster & { ready: boolean }

/** The live (latest, not rolled back) deployment of each pipeline, grouped by environment. */
function currentByEnvironment(deployments: Deployment[]): Map<string, Deployment[]> {
  const seen = new Set<string>()
  const out = new Map<string, Deployment[]>()
  const sorted = [...deployments].sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt))
  for (const d of sorted) {
    if (d.status === 'rolled_back' || d.rolledBack) continue
    const key = `${d.environment}|${d.pipelineId ?? `${d.repoFullName}/${d.pipelineName}`}`
    if (seen.has(key)) continue
    seen.add(key)
    out.set(d.environment, [...(out.get(d.environment) ?? []), d])
  }
  return out
}

const inputCls = 'w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50'

const TYPE_COLOR: Record<EnvType, string> = {
  production:  'text-red-400 bg-red-500/10 border-red-500/20',
  staging:     'text-yellow-400 bg-yellow-500/10 border-yellow-500/20',
  development: 'text-blue-400 bg-blue-500/10 border-blue-500/20',
  preview:     'text-violet-400 bg-violet-500/10 border-violet-500/20',
  custom:      'text-slate-400 bg-slate-500/10 border-slate-700/30',
}

function EnvModal({ env, envs, clusters, onClose, onSave }: { env?: Environment; envs: Environment[]; clusters: ClusterView[]; onClose: () => void; onSave: () => void }) {
  const [name, setName] = useState(env?.name ?? '')
  const [type, setType] = useState<EnvType>(env?.type ?? 'development')
  const [url, setUrl] = useState(env?.url ?? '')
  const [clusterName, setClusterName] = useState(env?.clusterName ?? '')
  const [promotesTo, setPromotesTo] = useState(env?.promotesTo ?? '')
  const [isProtected, setIsProtected] = useState(env?.protected ?? false)
  const [requiresApproval, setRequiresApproval] = useState(env?.requiresApproval ?? false)
  const [approvers, setApprovers] = useState(env?.approvers?.join(', ') ?? '')
  const [approverTeams, setApproverTeams] = useState<string[]>(env?.approverTeams ?? [])
  const [deployTeams, setDeployTeams] = useState<string[]>(env?.deployTeams ?? [])
  const [requireSignedImages, setRequireSignedImages] = useState(env?.requireSignedImages ?? false)
  const [requireProvenance, setRequireProvenance] = useState(env?.requireProvenance ?? false)
  const [cosignPublicKey, setCosignPublicKey] = useState(env?.cosignPublicKey ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const selectedCluster = clusters.find(c => c.name === clusterName)

  async function submit() {
    if (!clusterName) { setError('Select a registered cluster.'); return }
    setSaving(true)
    const body = {
      name, type, url: url || undefined,
      clusterName,
      promotesTo: promotesTo || undefined,
      requiresApproval, approvers: approvers.split(',').map(s => s.trim()).filter(Boolean),
      protected: isProtected,
      approverTeams, deployTeams,
      requireSignedImages, requireProvenance, cosignPublicKey: cosignPublicKey.trim(),
    }
    setError('')
    try {
      const response = await fetch(env ? `/api/environments/${env.id}` : '/api/environments', {
        method: env ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string }
        setError(data.error ?? `Could not save environment (${response.status}).`)
        return
      }
      onSave()
      onClose()
    } catch {
      setError('Network error while saving environment.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[#111827] border border-slate-700 rounded-2xl p-6 w-full max-w-lg" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-sm font-bold text-white">{env ? 'Edit Environment' : 'New Environment'}</h2>
          <button onClick={onClose}><X size={15} className="text-slate-500 hover:text-white" /></button>
        </div>
        <div className="space-y-4">
          {error && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{error}</div>}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="text-[11px] text-slate-400 block mb-1.5">Name</label>
              <input value={name} onChange={e => setName(e.target.value)} placeholder="production" className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50" />
            </div>
            <div>
              <label className="text-[11px] text-slate-400 block mb-1.5">Type</label>
              <select value={type} onChange={e => { const t = e.target.value as EnvType; setType(t); if (!env) setIsProtected(t === 'production' || t === 'staging') }} className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white focus:outline-none focus:border-emerald-500/50">
                {(['development', 'staging', 'production', 'preview', 'custom'] as EnvType[]).map(t => (
                  <option key={t} value={t} className="capitalize">{t}</option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">URL (optional)</label>
            <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://your-app.example.com" className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50" />
          </div>
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">
              Cluster
              <span className="ml-1.5 text-slate-600 font-mono">→ $DEPLOY_CLUSTER</span>
            </label>
            <select value={clusterName} onChange={e => setClusterName(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white focus:outline-none focus:border-emerald-500/50">
              <option value="">— select a registered cluster —</option>
              {clusters.map(c => (
                <option key={c.id} value={c.name} disabled={!c.ready}>{c.name}{c.ready ? '' : ' (check failed)'}</option>
              ))}
              {clusterName && !selectedCluster && <option value={clusterName} disabled>{clusterName} (not registered)</option>}
            </select>
            <p className="mt-1 text-[10px] text-slate-600">
              {clusters.length === 0
                ? 'No clusters registered yet — add one in the Clusters section first.'
                : 'Deploy stages for this environment use this cluster. The namespace comes from each deployment manifest.'}
            </p>
          </div>
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">Promotes to (optional)</label>
            <select value={promotesTo} onChange={e => setPromotesTo(e.target.value)} className={inputCls}>
              <option value="">— end of the promotion path —</option>
              {envs.filter(e => e.id !== env?.id).map(e => <option key={e.id} value={e.name}>{e.name}</option>)}
              {promotesTo && !envs.some(e => e.name === promotesTo) && <option value={promotesTo} disabled>{promotesTo} (not found)</option>}
            </select>
            <p className="mt-1 text-[10px] text-slate-600">Healthy deployments here can be promoted to this environment with the same image digest (e.g. dev → staging → prod). Its approval rules still apply.</p>
          </div>
          <label className="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" checked={isProtected} onChange={e => setIsProtected(e.target.checked)} className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30" />
            <span className="text-xs text-slate-300">Protected — only admins can manually run pipelines that deploy here</span>
          </label>
          <label className="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" checked={requiresApproval} onChange={e => setRequiresApproval(e.target.checked)} className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30" />
            <span className="text-xs text-slate-300">Require manual approval before deploy <span className="text-slate-600">(deploy stages wait on the Runs page until an approver decides; with no approvers listed, any admin can decide)</span></span>
          </label>
          {requiresApproval && (
            <div>
              <label className="text-[11px] text-slate-400 block mb-1.5">Approver emails (comma-separated)</label>
              <input value={approvers} onChange={e => setApprovers(e.target.value)} placeholder="lead@example.com, ops@example.com" className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50" />
              <label className="text-[11px] text-slate-400 block mt-3 mb-1.5">Approver teams <span className="text-slate-600">(members can also approve)</span></label>
              <TeamPicker value={approverTeams} onChange={setApproverTeams} />
            </div>
          )}
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">Deploy teams <span className="text-slate-600">(optional — when set, only admins and these teams can manually run pipelines that deploy here)</span></label>
            <TeamPicker value={deployTeams} onChange={setDeployTeams} />
          </div>
          <div className="rounded-lg border border-slate-800 p-3 space-y-2">
            <div className="text-[11px] text-slate-400">Verify before deploy <span className="text-slate-600">(the runner runs cosign verify for every image digest before applying; fails closed)</span></div>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={requireSignedImages} onChange={e => setRequireSignedImages(e.target.checked)} className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30" />
              <span className="text-xs text-slate-300">Require signed images</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={requireProvenance} onChange={e => setRequireProvenance(e.target.checked)} className="w-4 h-4 rounded border-slate-700 bg-slate-900 text-emerald-500 focus:ring-emerald-500/30" />
              <span className="text-xs text-slate-300">Require SLSA provenance attestation</span>
            </label>
            {(requireSignedImages || requireProvenance) && (
              <div>
                <label className="text-[11px] text-slate-400 block mb-1.5">Cosign public key (PEM) <span className="text-slate-600">— or set the vault variable COSIGN_PUBLIC_KEY for this environment</span></label>
                <textarea rows={3} value={cosignPublicKey} onChange={e => setCosignPublicKey(e.target.value)} placeholder={'-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'} className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-mono text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50" />
              </div>
            )}
          </div>
        </div>
        <div className="flex gap-3 mt-6">
          <button onClick={onClose} className="flex-1 py-2.5 rounded-xl border border-slate-700 text-slate-400 text-sm hover:border-slate-600 transition-colors">Cancel</button>
          <button onClick={submit} disabled={saving}
            className="flex-1 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50 transition-colors">
            {saving ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Saving…</> : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ClustersPanel({ clusters, envs, onChange }: { clusters: ClusterView[]; envs: Environment[]; onChange: () => void }) {
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [kubeconfigPath, setKubeconfigPath] = useState('')
  const [context, setContext] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  async function call(key: string, url: string, init: RequestInit) {
    setBusy(key); setError('')
    try {
      const response = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init })
      const data = await response.json().catch(() => ({})) as { error?: string }
      if (!response.ok) { setError(data.error ?? `Request failed (${response.status}).`); return false }
      onChange()
      return true
    } catch {
      setError('Network error.')
      return false
    } finally {
      setBusy(null)
    }
  }

  async function register() {
    const ok = await call('new', '/api/clusters', { method: 'POST', body: JSON.stringify({ name: name.trim(), kubeconfigPath: kubeconfigPath.trim(), context: context.trim() }) })
    if (ok) { setAdding(false); setName(''); setKubeconfigPath(''); setContext('') }
  }

  return (
    <div className="bg-[#0d1117] border border-slate-800/60 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Server className="w-4 h-4 text-emerald-400" /> Clusters</h2>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Only registered clusters that pass the check (reachable, can deploy, not cluster-admin) can be assigned to environments.
          </p>
        </div>
        <button onClick={() => { setAdding(v => !v); setError('') }}
          className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-700 text-slate-300 hover:text-white text-xs font-bold transition-colors">
          <Plus className="w-3.5 h-3.5" /> Register Cluster
        </button>
      </div>
      {error && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{error}</div>}
      {adding && (
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end border border-slate-800 rounded-lg p-3">
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">Name</label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="k3d-cicd" className={inputCls} />
          </div>
          <div className="md:col-span-2">
            <label className="text-[11px] text-slate-400 block mb-1.5">Kubeconfig path on the VynCICD server</label>
            <input value={kubeconfigPath} onChange={e => setKubeconfigPath(e.target.value)} placeholder="/home/vyncicd/.kube/deployer.yaml" className={inputCls} />
          </div>
          <div>
            <label className="text-[11px] text-slate-400 block mb-1.5">Context (optional)</label>
            <input value={context} onChange={e => setContext(e.target.value)} placeholder="current-context" className={inputCls} />
          </div>
          <div className="md:col-span-4 flex justify-end">
            <button onClick={register} disabled={busy === 'new' || !name.trim() || !kubeconfigPath.trim()}
              className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2">
              {busy === 'new' ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking…</> : 'Test & Register'}
            </button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {clusters.map(c => {
          const usedBy = envs.filter(e => e.clusterName === c.name).map(e => e.name)
          return (
            <div key={c.id} className="border border-slate-800 rounded-lg p-3 text-[11px] space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-white text-xs">{c.name}</span>
                <div className="flex items-center gap-2">
                  <button title="Re-test" disabled={busy === c.id} onClick={() => call(c.id, `/api/clusters/${c.id}`, { method: 'POST' })} className="text-slate-500 hover:text-white">
                    <RefreshCw className={cn('w-3.5 h-3.5', busy === c.id && 'animate-spin')} />
                  </button>
                  <button title="Delete" onClick={() => { if (confirm(`Delete cluster "${c.name}"?`)) void call(c.id, `/api/clusters/${c.id}`, { method: 'DELETE' }) }} className="text-slate-600 hover:text-red-400">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              {c.ready
                ? <div className="flex items-center gap-1.5 text-emerald-400"><CheckCircle2 className="w-3 h-3" /> Ready · {c.lastCheck?.version} · default ns {c.lastCheck?.defaultNamespace}</div>
                : <div className="flex items-start gap-1.5 text-red-400"><AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" /> {c.lastCheck?.errors?.join(' ') || 'Not checked yet.'}</div>}
              <div className="text-slate-500 font-mono break-all">{c.kubeconfigPath}{c.context ? ` · ${c.context}` : ''}</div>
              <div className="text-slate-500">Used by: <span className="text-slate-300">{usedBy.length ? usedBy.join(', ') : 'no environments'}</span></div>
              {c.lastCheck?.checkedAt && <div className="text-slate-600">Checked {timeAgo(c.lastCheck.checkedAt)}</div>}
            </div>
          )
        })}
        {clusters.length === 0 && <div className="col-span-full text-center text-xs text-slate-600 py-4">No clusters registered.</div>}
      </div>
    </div>
  )
}

export default function EnvironmentsPage() {
  const { data: envs, error: envsError, mutate } = useSWR<EnvironmentView[]>('/api/environments', fetchList)
  const { data: clusters = [], mutate: mutateClusters } = useSWR<ClusterView[]>('/api/clusters', fetchList)
  const { data: deployments = [] } = useSWR<Deployment[]>('/api/deployments?limit=200', fetchList)
  const current = currentByEnvironment(deployments)
  const [editEnv, setEditEnv] = useState<Environment | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [actionError, setActionError] = useState('')

  async function deleteEnv(id: string, name: string) {
    if (!confirm(`Delete environment "${name}"?`)) return
    setActionError('')
    try {
      const response = await fetch(`/api/environments/${id}`, { method: 'DELETE' })
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string }
        setActionError(data.error ?? `Environment could not be deleted (${response.status}).`)
        return
      }
      await mutate().catch(() => undefined)
    } catch {
      setActionError('Environment could not be deleted. Refresh and try again.')
    }
  }

  return (
    <div className="space-y-4 max-w-screen-xl">
      {(showNew || editEnv) && (
        <EnvModal env={editEnv ?? undefined} envs={envs ?? []} clusters={clusters} onClose={() => { setShowNew(false); setEditEnv(null) }} onSave={() => mutate()} />
      )}
      {envsError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">Environments could not be loaded. Refresh to try again.</div>}
      {actionError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{actionError}</div>}

      <ClustersPanel clusters={clusters} envs={envs ?? []} onChange={() => { void mutateClusters(); void mutate() }} />

      <div className="flex justify-end">
        <button onClick={() => setShowNew(true)}
          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-bold transition-colors">
          <Plus className="w-3.5 h-3.5" /> New Environment
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {(envs ?? []).map(env => (
          <div key={env.id} className="bg-[#0d1117] border border-slate-800/60 rounded-xl p-4 hover:border-slate-700/60 transition-colors">
            <div className="flex items-start justify-between mb-3">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-emerald-400" />
                <span className="text-sm font-semibold text-white capitalize">{env.name}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className={cn('text-[10px] font-bold px-1.5 py-0.5 rounded border capitalize', TYPE_COLOR[env.type])}>{env.type}</span>
                <button onClick={() => setEditEnv(env)} className="text-slate-500 hover:text-white transition-colors text-[10px]">Edit</button>
                <button onClick={() => deleteEnv(env.id, env.name)} className="text-slate-600 hover:text-red-400 transition-colors"><Trash2 className="w-3.5 h-3.5" /></button>
              </div>
            </div>
            <div className="space-y-2 text-[11px]">
              {env.url && (
                <a href={env.url} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-slate-400 hover:text-emerald-400 transition-colors">
                  <ExternalLink className="w-3 h-3" /> {env.url}
                </a>
              )}
              {env.clusterName && (
                <div className="text-slate-500">Cluster: <span className="text-white font-mono">{env.clusterName}</span> <span className="text-slate-700">($DEPLOY_CLUSTER)</span></div>
              )}
              {env.deployReady === false && (
                <div className="flex items-start gap-1.5 text-red-400"><AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" /> {env.deployProblem}</div>
              )}
              {env.protected && (
                <div className="flex items-center gap-1.5 text-slate-400"><Lock className="w-3 h-3" /> Protected</div>
              )}
              {env.requiresApproval && (
                <div className="flex items-center gap-1.5 text-yellow-400">
                  <Lock className="w-3 h-3" /> Requires approval
                </div>
              )}
              {(env.requireSignedImages || env.requireProvenance) && (
                <div className="flex items-center gap-1.5 text-sky-400">
                  <Lock className="w-3 h-3" /> Verifies {[env.requireSignedImages && 'signatures', env.requireProvenance && 'provenance'].filter(Boolean).join(' + ')}
                </div>
              )}
              {env.approvers.length > 0 && (
                <div className="text-slate-500">Approvers: <span className="text-white">{env.approvers.join(', ')}</span></div>
              )}
              {env.promotesTo && (
                <div className="text-slate-500">Promotes to: <span className="text-white">{env.promotesTo}</span></div>
              )}
              {(current.get(env.name) ?? []).map(d => (
                <div key={d.id} className="rounded-lg bg-slate-900/60 border border-slate-800 px-2 py-1.5">
                  <div className="text-slate-500">Current: <span className="text-white">{d.pipelineName}</span> <span className="font-mono text-slate-300">{d.version}</span> <span className="text-slate-600">· {d.deployTool ?? 'kubectl'} · {timeAgo(d.deployedAt)}</span></div>
                  {d.image && <div className="font-mono text-[10px] text-slate-400 truncate" title={d.image}>{d.image}</div>}
                </div>
              ))}
              <a href={`/deployments?environment=${encodeURIComponent(env.name)}`} className="inline-flex text-emerald-400 hover:text-emerald-300 underline">
                View deployments
              </a>
              <div className="text-slate-600">Created {timeAgo(env.createdAt)}</div>
              <div className="pt-2 border-t border-slate-800/60">
                <SecretsPanel scope="environment" scopeId={env.name} hint="Injected into deploy stages that target this environment. Admins only." />
              </div>
            </div>
          </div>
        ))}
        {envs && envs.length === 0 && !envsError && (
          <div className="col-span-full bg-[#0d1117] border border-dashed border-slate-800 rounded-xl p-10 text-center text-sm text-slate-600">
            No environments configured.
          </div>
        )}
        {!envs && !envsError && <div className="col-span-full text-center text-sm text-slate-600">Loading environments…</div>}
      </div>
    </div>
  )
}
