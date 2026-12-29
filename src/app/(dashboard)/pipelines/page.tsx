'use client'

import useSWR from 'swr'
import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { GitBranch, Play, ToggleLeft, ToggleRight, Plus, ChevronRight, X, Trash2, Pencil } from 'lucide-react'
import { timeAgo, cn } from '@/lib/utils'
import { fetchJson, fetchList } from '@/lib/fetch-json'
import type { Pipeline, Repository, PipelineStage, DeployTool } from '@/lib/data-store'
import type { Environment } from '@/lib/data-store'
import type { PipelineTarget } from '@/lib/pipeline-target'
import SecretsPanel from '@/components/SecretsPanel'
import { EMPTY_ENGINE_FORM, PipelineDefinitionFields, type EngineFormState } from '@/components/PipelineDefinitionFields'
import PipelineEventsFields, { eventsFormFromPipeline, eventsFormToBody, type PipelineEventsForm } from '@/components/pipelines/PipelineEventsFields'
import DeployStrategyFields from '@/components/pipelines/DeployStrategyFields'
import SupplyChainStageFields from '@/components/pipelines/SupplyChainStageFields'
import { formatTemplateInputs, parseTemplateInputs } from '@/lib/template-spec'

const STAGE_TYPES = ['run', 'test', 'build', 'scan', 'deploy', 'notify'] as const
const STAGE_INPUT = 'w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500'

function parseSetLines(text: string): Record<string, string> | undefined {
  const entries = text.split('\n').map(l => l.trim()).filter(l => l.includes('='))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()] as const)
    .filter(([k]) => k)
  return entries.length ? Object.fromEntries(entries) : undefined
}

/** Helm deploy-stage fields. List/map fields keep their raw text locally so typing separators is not lost. */
function HelmStageFields({ stage, onChange }: { stage: PipelineStage; onChange: (patch: Partial<PipelineStage>) => void }) {
  const [valuesText, setValuesText] = useState((stage.valuesFiles ?? []).join('\n'))
  const [setText, setSetText] = useState(Object.entries(stage.set ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'))
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <input className={STAGE_INPUT} placeholder="chart: ./charts/app or repo/chart" value={stage.chart ?? ''} onChange={e => onChange({ chart: e.target.value })} />
        <input className={STAGE_INPUT} placeholder="chart version (repo/OCI charts)" value={stage.chartVersion ?? ''} onChange={e => onChange({ chartVersion: e.target.value || undefined })} />
        <input className={STAGE_INPUT} placeholder="release name, e.g. myapp-{{env}}" value={stage.release ?? ''} onChange={e => onChange({ release: e.target.value })} />
        <input className={STAGE_INPUT} placeholder="namespace" value={stage.namespace ?? ''} onChange={e => onChange({ namespace: e.target.value })} />
        <input className={STAGE_INPUT} placeholder="timeout (default 5m)" value={stage.helmTimeout ?? ''} onChange={e => onChange({ helmTimeout: e.target.value || undefined })} />
      </div>
      <textarea
        className={cn(STAGE_INPUT, 'resize-none')} rows={2}
        placeholder={'values files, one per line, e.g.\nvalues-{{env}}.yaml'}
        value={valuesText}
        onChange={e => {
          setValuesText(e.target.value)
          const files = e.target.value.split(/[\n,]/).map(v => v.trim()).filter(Boolean)
          onChange({ valuesFiles: files.length ? files : undefined })
        }}
      />
      <textarea
        className={cn(STAGE_INPUT, 'resize-none')} rows={2}
        placeholder={'--set values, key=value per line, e.g.\nimage.repository=${VYNCICD_IMAGE_REPOSITORY}\nimage.digest=${VYNCICD_IMAGE_DIGEST}'}
        value={setText}
        onChange={e => { setSetText(e.target.value); onChange({ set: parseSetLines(e.target.value) }) }}
      />
      <p className="text-[10px] text-slate-500">
        Runs <code>helm upgrade --install --atomic --wait</code>. <code>{'{{env}}'}</code> becomes the environment name; <code>{'${VAR}'}</code> in values uses pipeline variables.
        Reference <code>{'${VYNCICD_IMAGE_REPOSITORY}'}</code>/<code>{'${VYNCICD_IMAGE_DIGEST}'}</code> so promotions and rollbacks deploy the pinned digest.
      </p>
    </div>
  )
}

const STAGE_DEFAULTS: Record<string, Partial<PipelineStage>> = {
  lint:       { name: 'lint',       type: 'run',    run: 'echo "[lint] go vet..." && docker run --rm -v "$(pwd)":/app -w /app golang:1.22-alpine go vet ./...' },
  test:       { name: 'test',       type: 'test',   run: 'echo "[test] go test..." && docker run --rm -v "$(pwd)":/app -w /app golang:1.22-alpine go test ./... -v' },
  build:      { name: 'build',      type: 'build',  run: 'echo "[build] building ${IMAGE}" && docker build -t "${IMAGE}" . && docker push "${IMAGE}" && echo "Image pushed: ${IMAGE}"' },
  scan:       { name: 'scan',       type: 'scan',   image: '' },
  'deploy-dev': { name: 'deploy-dev', type: 'deploy', environment: 'dev', manifest: '' },
}

const BLANK_STAGE = (): PipelineStage => ({ name: '', type: 'run', run: '' })

const STATUS_COLOR: Record<string, string> = {
  success:   'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
  failed:    'text-red-400 bg-red-500/10 border-red-500/20',
  running:   'text-blue-400 bg-blue-500/10 border-blue-500/20',
  pending:   'text-slate-400 bg-slate-500/10 border-slate-700/30',
  cancelled: 'text-slate-500 bg-slate-800/40 border-slate-700/30',
  awaiting_approval: 'text-amber-400 bg-amber-500/10 border-amber-500/20',
}

const TRIGGER_LABEL: Record<string, string> = {
  push: 'Push', pull_request: 'PR', tag: 'Tag', schedule: 'Scheduled', manual: 'Manual',
}

export function pipelineRunHref(pipelineId: string, runId?: string) {
  const params = new URLSearchParams({ pipelineId })
  if (runId) params.set('runId', runId)
  return `/runs?${params.toString()}`
}

export function pipelinePageFilters(search: { get(name: string): string | null }) {
  return { repoId: search.get('repoId'), pipelineId: search.get('pipelineId') }
}

function TargetRow({ label, value, href }: { label: string; value?: string; href?: string }) {
  return (
    <div className="bg-slate-900/50 rounded-lg p-3 min-w-0">
      <div className="text-[10px] text-slate-500 mb-1">{label}</div>
      {href
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="block text-xs text-emerald-400 hover:text-emerald-300 underline font-mono truncate">{value || href}</a>
        : <div className="text-xs text-white font-mono truncate">{value || '—'}</div>}
    </div>
  )
}

function DeployTargetPanel({ pipelineId }: { pipelineId: string }) {
  const { data, error, isLoading } = useSWR<PipelineTarget>(`/api/pipelines/${pipelineId}/target`, (u: string) => fetchJson<PipelineTarget>(u))
  return (
    <div className="mb-5">
      <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-3">Deploy target</div>
      {isLoading && <div className="text-xs text-slate-500">Resolving…</div>}
      {error && <div className="text-xs text-amber-400">Deploy target could not be loaded.</div>}
      {data?.mode === 'native' && (
        data.stages.length === 0
          ? <div className="text-xs text-slate-500">No deploy stage — this pipeline does not deploy.</div>
          : <div className="space-y-2">
              {data.stages.map(s => (
                <div key={s.stage} className="bg-slate-900/50 rounded-lg p-3 text-xs">
                  <span className="text-white font-medium">{s.stage}</span>
                  {s.ok
                    ? <span className="text-slate-300"> → <span className="text-emerald-400">{s.environment}</span>{s.protected ? ' (protected)' : ''} ⎈ <span className="text-cyan-400">{s.cluster}</span> <span className="text-slate-500">· {s.tool ? `${s.tool}: ${s.source}` : 'namespace from manifest'}</span></span>
                    : <span className="text-amber-400"> — {s.problem}</span>}
                </div>
              ))}
            </div>
      )}
      {data?.mode === 'argocd' && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <TargetRow label="Argo CD application" value={data.application} />
            <TargetRow label="Project" value={data.project} />
            {data.ok && <>
              <TargetRow label="Destination cluster" value={data.destination?.inCluster ? `in-cluster (${data.destination?.server ?? data.destination?.name})` : data.destination?.server ?? data.destination?.name} />
              <TargetRow label="Namespace" value={data.destination?.namespace} />
              <TargetRow label="Source" value={[data.source?.repoURL, data.source?.path].filter(Boolean).join(' · ')} />
              <TargetRow label="Revision · sync · health" value={[data.source?.targetRevision, data.sync, data.health].filter(Boolean).join(' · ')} />
            </>}
          </div>
          <p className={cn('mt-2 text-[10px]', data.ok ? 'text-slate-500' : 'text-amber-400')}>
            {data.ok ? 'Read live from Argo CD. Change the target in the Argo CD Application, not in VynCICD.' : data.error}
          </p>
        </>
      )}
      {data?.mode === 'jenkinsfile' && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <TargetRow label="Jenkins job" value={data.job} href={data.jobUrl} />
            {data.scriptSource === 'inline' && <TargetRow label="Pipeline script" value="Inline in the Jenkins job (not in Git)" href={data.configureUrl} />}
            {data.scriptSource === 'scm' && <TargetRow label={`Jenkinsfile${data.scriptBranch ? ` @ ${data.scriptBranch}` : ''}`} value={data.jenkinsfileUrl ? data.jenkinsfilePath : `${data.jenkinsfilePath} in ${data.scriptRepo ?? 'unknown repo'}`} href={data.jenkinsfileUrl} />}
            {data.scriptSource === 'unknown' && <TargetRow label="Pipeline script" value="Unknown" />}
          </div>
          <p className={cn('mt-2 text-[10px]', data.jobError ? 'text-amber-400' : 'text-slate-500')}>
            {data.jobError
              ? `Jenkins job details unavailable: ${data.jobError}`
              : data.scriptSource === 'inline'
                ? 'The script is stored in the job\'s configuration in Jenkins. It and its Jenkins credentials decide the cluster and namespace; VynCICD does not control them.'
                : 'The Jenkinsfile and its Jenkins credentials decide the cluster and namespace; VynCICD does not control them.'}
          </p>
        </>
      )}
    </div>
  )
}

function PipelinesPageContent() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const { repoId: queryRepoId, pipelineId: queryPipelineId } = pipelinePageFilters(searchParams)
  const { data: pipelines, error: pipelinesError, mutate } = useSWR<Pipeline[]>('/api/pipelines', fetchList, { refreshInterval: 15000 })
  const { data: repos = [], error: reposError } = useSWR<Repository[]>('/api/repositories', fetchList)
  const { data: environments = [], error: environmentsError } = useSWR<(Environment & { deployReady?: boolean; deployProblem?: string })[]>('/api/environments', fetchList)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [repositoryFilter, setRepositoryFilter] = useState<string | null>(null)
  const [pendingRepoSelection, setPendingRepoSelection] = useState<string | null>(null)
  const visiblePipelines = (pipelines ?? [])
    .filter(p => !repositoryFilter || p.repoId === repositoryFilter)
    .sort((a, b) => Number(!!b.lastRunAt) - Number(!!a.lastRunAt)
      || Date.parse(b.lastRunAt ?? b.createdAt) - Date.parse(a.lastRunAt ?? a.createdAt) || 0)
  const selected = visiblePipelines.find(p => p.id === selectedId)
  const [triggeringId, setTriggeringId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')
  const [lastTriggered, setLastTriggered] = useState<{ pipelineId: string; runId: string; status: 'started' | 'failed' } | null>(null)

  useEffect(() => {
    setRepositoryFilter(queryRepoId)
    setSelectedId(queryPipelineId)
    setPendingRepoSelection(queryRepoId && !queryPipelineId ? queryRepoId : null)
  }, [queryRepoId, queryPipelineId])

  useEffect(() => {
    if (!pendingRepoSelection || !pipelines) return
    setSelectedId(pipelines.find(p => p.repoId === pendingRepoSelection)?.id ?? null)
    setPendingRepoSelection(null)
  }, [pipelines, pendingRepoSelection])

  // New pipeline modal state
  const [showModal, setShowModal] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState({ name: '', repoId: '', branch: 'main', schedule: '', executionMode: 'native' as 'native' | 'jenkinsfile' | 'argocd', jenkinsJob: '', jenkinsfilePath: 'Jenkinsfile', jenkinsParameters: '', argoCdApplication: '', argoCdProject: 'vyncicd-test' })
  const [stages, setStages] = useState<PipelineStage[]>([
    { ...STAGE_DEFAULTS.lint } as PipelineStage,
    { ...STAGE_DEFAULTS.test } as PipelineStage,
    { ...STAGE_DEFAULTS.build } as PipelineStage,
    { ...STAGE_DEFAULTS.scan } as PipelineStage,
    { ...STAGE_DEFAULTS['deploy-dev'] } as PipelineStage,
  ])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [engine, setEngine] = useState<EngineFormState>(EMPTY_ENGINE_FORM)
  const [templateForm, setTemplateForm] = useState({ extends: '', with: '' })
  const fromRepo = form.executionMode === 'native' && engine.definitionSource === 'repo'

  function engineBody() {
    if (form.executionMode !== 'native') return {}
    return {
      definitionSource: engine.definitionSource,
      definitionPath: engine.definitionPath.trim(),
      runsOn: engine.runsOn.split(',').map(l => l.trim()).filter(Boolean),
      executor: engine.executor,
    }
  }

  function templateBody() {
    if (form.executionMode !== 'native' || fromRepo) return {}
    const ref = templateForm.extends.trim()
    return { extends: ref, extendsWith: ref ? parseTemplateInputs(templateForm.with) : undefined }
  }

  const [events, setEvents] = useState<PipelineEventsForm>(eventsFormFromPipeline())
  const { data: me } = useSWR<{ id: string; email: string; role: 'admin' | 'editor' | 'viewer'; teamIds?: string[] }>('/api/auth/me', fetchJson)
  const isAdmin = me?.role === 'admin'
  // Mirrors the server rule in lib/access.ts; the API remains the source of truth.
  const editProblem = (p: Pipeline): string | null => {
    if (!me || me.role === 'admin') return null
    if (me.role !== 'editor') return 'Viewers have read-only access.'
    if (p.ownerTeams?.length && !p.ownerTeams.some(t => me.teamIds?.includes(t))) return 'Only admins or members of the owning teams can change or run this pipeline.'
    return null
  }

  function openModal() {
    setEditingId(null)
    setEngine(EMPTY_ENGINE_FORM)
    setTemplateForm({ extends: '', with: '' })
    setEvents(eventsFormFromPipeline())
    setForm({ name: '', repoId: repos[0]?.id ?? '', branch: 'main', schedule: '', executionMode: 'native', jenkinsJob: '', jenkinsfilePath: 'Jenkinsfile', jenkinsParameters: '', argoCdApplication: '', argoCdProject: 'vyncicd-test' })
    setStages([
      { ...STAGE_DEFAULTS.lint } as PipelineStage,
      { ...STAGE_DEFAULTS.test } as PipelineStage,
      { ...STAGE_DEFAULTS.build } as PipelineStage,
      { ...STAGE_DEFAULTS.scan } as PipelineStage,
      { ...STAGE_DEFAULTS['deploy-dev'] } as PipelineStage,
    ])
    setError('')
    setShowModal(true)
  }

  function updateStage(i: number, patch: Partial<PipelineStage>) {
    setStages(prev => prev.map((s, idx) => idx === i ? { ...s, ...patch } : s))
  }

  function addStage() {
    setStages(prev => [...prev, BLANK_STAGE()])
  }

  function removeStage(i: number) {
    setStages(prev => prev.filter((_, idx) => idx !== i))
  }

  function deployStageError(): string | null {
    if (form.executionMode !== 'native' || engine.definitionSource === 'repo') return null
    for (const s of stages.filter(st => st.type === 'deploy')) {
      const env = environments.find(e => e.name === s.environment)
      if (!s.environment) return `Deploy stage "${s.name || 'unnamed'}" must target an environment.`
      if (!env) return `Deploy stage "${s.name}": environment "${s.environment}" does not exist.`
      if (env.deployReady === false) return `Deploy stage "${s.name}": ${env.deployProblem}`
    }
    return null
  }

  async function createPipeline() {
    const stageProblem = deployStageError()
    if (stageProblem) { setError(stageProblem); return }
    if (!form.name.trim() || !form.repoId || !form.branch.trim()) {
      setError('Name, repository and branch are required.')
      return
    }
    if (form.executionMode === 'native' && !fromRepo && stages.length === 0 && !templateForm.extends.trim()) { setError('Add at least one stage.'); return }
    if (form.executionMode === 'native' && !fromRepo) for (const s of stages) {
      if (!s.name.trim()) { setError('All stages must have a name.'); return }
    }
    if (form.executionMode === 'jenkinsfile' && !form.jenkinsJob.trim()) { setError('Jenkins job is required.'); return }
    if (form.executionMode === 'argocd' && !form.argoCdApplication.trim()) { setError('Argo CD application is required.'); return }
    setSaving(true); setError('')
    try {
      const res = await fetch('/api/pipelines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          repoId: form.repoId,
          branch: form.branch.trim(),
          triggerOn: ['push'],
          schedule: form.schedule.trim(),
          executionMode: form.executionMode,
          jenkinsJob: form.executionMode === 'jenkinsfile' ? form.jenkinsJob.trim() : undefined,
          jenkinsfilePath: form.executionMode === 'jenkinsfile' ? form.jenkinsfilePath.trim() || 'Jenkinsfile' : undefined,
          jenkinsParameters: form.executionMode === 'jenkinsfile' ? Object.fromEntries(form.jenkinsParameters.split('\n').map(line => line.split('=').map(v => v.trim())).filter(pair => pair.length === 2 && pair[0])) : undefined,
          stages: form.executionMode === 'native' ? stages.map(st => st.dependsOn ? { ...st, dependsOn: st.dependsOn.filter(Boolean) } : st) : [],
          argoCdApplication: form.executionMode === 'argocd' ? form.argoCdApplication.trim() : undefined,
          argoCdProject: form.executionMode === 'argocd' ? form.argoCdProject.trim() : undefined,
          environments: stages.filter(s => s.environment).map(s => s.environment!),
          ...engineBody(),
          ...templateBody(),
          ...eventsFormToBody(events, isAdmin),
        }),
      })
      if (!res.ok) { const d = await res.json(); setError(d.error ?? 'Failed to create pipeline'); return }
      setShowModal(false)
      mutate()
    } catch {
      setError('Network error while creating pipeline.')
    } finally {
      setSaving(false)
    }
  }

  function openEditModal(p: Pipeline) {
    setEditingId(p.id)
    setForm({ name: p.name, repoId: p.repoId, branch: p.branch, schedule: p.schedule ?? '', executionMode: p.executionMode ?? 'native', jenkinsJob: p.jenkinsJob ?? '', jenkinsfilePath: p.jenkinsfilePath ?? 'Jenkinsfile', jenkinsParameters: Object.entries(p.jenkinsParameters ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'), argoCdApplication: p.argoCdApplication ?? '', argoCdProject: p.argoCdProject ?? 'vyncicd-test' })
    setStages(p.stages.map(s => ({ ...s })))
    setEngine({ definitionSource: p.definitionSource === 'repo' ? 'repo' : 'ui', definitionPath: p.definitionPath ?? EMPTY_ENGINE_FORM.definitionPath, runsOn: (p.runsOn ?? []).join(', '), executor: p.executor ?? '' })
    setEvents(eventsFormFromPipeline(p))
    setTemplateForm({ extends: p.extends ?? '', with: formatTemplateInputs(p.extendsWith) })
    setError('')
    setShowModal(true)
  }

  async function savePipeline() {
    const stageProblem = deployStageError()
    if (stageProblem) { setError(stageProblem); return }
    if (!form.name.trim() || !form.repoId || !form.branch.trim()) {
      setError('Name, repository and branch are required.')
      return
    }
    if (form.executionMode === 'native' && !fromRepo && stages.length === 0 && !templateForm.extends.trim()) { setError('Add at least one stage.'); return }
    if (form.executionMode === 'native' && !fromRepo) for (const s of stages) {
      if (!s.name.trim()) { setError('All stages must have a name.'); return }
    }
    if (form.executionMode === 'jenkinsfile' && !form.jenkinsJob.trim()) { setError('Jenkins job is required.'); return }
    if (form.executionMode === 'argocd' && !form.argoCdApplication.trim()) { setError('Argo CD application is required.'); return }
    setSaving(true); setError('')
    try {
      const res = await fetch(`/api/pipelines/${editingId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          repoId: form.repoId,
          branch: form.branch.trim(),
          schedule: form.schedule.trim(),
          executionMode: form.executionMode,
          jenkinsJob: form.executionMode === 'jenkinsfile' ? form.jenkinsJob.trim() : undefined,
          jenkinsfilePath: form.executionMode === 'jenkinsfile' ? form.jenkinsfilePath.trim() || 'Jenkinsfile' : undefined,
          jenkinsParameters: form.executionMode === 'jenkinsfile' ? Object.fromEntries(form.jenkinsParameters.split('\n').map(line => line.split('=').map(v => v.trim())).filter(pair => pair.length === 2 && pair[0])) : undefined,
          stages: form.executionMode === 'native' ? stages.map(st => st.dependsOn ? { ...st, dependsOn: st.dependsOn.filter(Boolean) } : st) : [],
          argoCdApplication: form.executionMode === 'argocd' ? form.argoCdApplication.trim() : undefined,
          argoCdProject: form.executionMode === 'argocd' ? form.argoCdProject.trim() : undefined,
          environments: stages.filter(s => s.environment).map(s => s.environment!),
          ...engineBody(),
          ...templateBody(),
          ...eventsFormToBody(events, isAdmin),
        }),
      })
      if (!res.ok) { const d = await res.json(); setError(d.error ?? 'Failed to save'); return }
      setShowModal(false)
      setEditingId(null)
      mutate()
    } catch {
      setError('Network error while saving pipeline.')
    } finally {
      setSaving(false)
    }
  }

  async function deletePipeline(id: string, name: string) {
    if (!confirm(`Delete pipeline "${name}"? This cannot be undone.`)) return
    setActionError('')
    try {
      const response = await fetch(`/api/pipelines/${id}`, { method: 'DELETE' })
      if (!response.ok) throw new Error(`Request failed (${response.status})`)
      if (selectedId === id) setSelectedId(null)
      await mutate().catch(() => undefined)
    } catch {
      setActionError('Pipeline could not be deleted. Refresh and try again.')
    }
  }

  async function toggleEnabled(id: string, current: boolean) {
    setActionError('')
    try {
      const response = await fetch(`/api/pipelines/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !current }),
      })
      if (!response.ok) throw new Error(`Request failed (${response.status})`)
      await mutate().catch(() => undefined)
    } catch {
      setActionError(`Pipeline could not be ${current ? 'disabled' : 'enabled'}. Refresh and try again.`)
    }
  }

  async function triggerManual(id: string) {
    setTriggeringId(id)
    setActionError('')
    setLastTriggered(null)
    try {
      const response = await fetch(`/api/pipelines/${id}/trigger`, { method: 'POST' })
      const result = await response.json() as { runId?: string; error?: string }
      await mutate().catch(() => undefined)
      if (!response.ok || !result.runId) {
        setActionError(`${result.error ?? 'Pipeline run could not be started.'}${result.runId ? ` Run ${result.runId} was recorded; check its status.` : ''}`)
        if (result.runId) setLastTriggered({ pipelineId: id, runId: result.runId, status: 'failed' })
      } else {
        setLastTriggered({ pipelineId: id, runId: result.runId, status: 'started' })
      }
    } catch {
      setActionError('Network error while starting the pipeline run.')
    } finally {
      setTriggeringId(null)
    }
  }

  return (
    <div className="space-y-4 max-w-screen-2xl">
      {pipelinesError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">Pipelines could not be loaded. Refresh to try again.</div>}
      {reposError && <div role="alert" className="rounded-lg border border-amber-500/20 bg-amber-500/10 p-3 text-xs text-amber-400">Repositories could not be loaded; pipeline creation may be unavailable.</div>}
      {environmentsError && <div role="alert" className="rounded-lg border border-amber-500/20 bg-amber-500/10 p-3 text-xs text-amber-400">Environments could not be loaded; cluster choices may be incomplete.</div>}
      {actionError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{actionError}</div>}
      {lastTriggered && <div role="status" className={cn('rounded-lg border p-3 text-xs', lastTriggered.status === 'started' ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400' : 'border-amber-500/20 bg-amber-500/10 text-amber-300')}>
        {lastTriggered.status === 'started' ? 'Run started.' : 'Run was recorded but failed to start.'} <a className="underline" href={pipelineRunHref(lastTriggered.pipelineId, lastTriggered.runId)}>View run details</a>
      </div>}
      {repositoryFilter && <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs text-slate-400">
        Showing pipelines for {repos.find(repo => repo.id === repositoryFilter)?.fullName ?? 'the selected repository'}.
        <button type="button" onClick={() => router.replace('/pipelines')} className="text-emerald-400 hover:text-emerald-300">Clear filter</button>
      </div>}
      <div className="flex justify-end">
        <button
          onClick={openModal}
          disabled={Boolean(me) && !isAdmin}
          title={me && !isAdmin ? 'Only admins can create pipelines' : undefined}
          className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-bold transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
          <Plus className="w-3.5 h-3.5" /> New Pipeline
        </button>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        {/* List */}
        <div className="xl:col-span-1 space-y-2">
          {visiblePipelines.map(p => (
            <div
              key={p.id}
              onClick={() => setSelectedId(p.id === selectedId ? null : p.id)}
              className={cn(
                'bg-[#0d1117] border rounded-xl p-4 cursor-pointer transition-all',
                selectedId === p.id ? 'border-emerald-500/50 ring-1 ring-emerald-500/20' : 'border-slate-800/60 hover:border-slate-700/60'
              )}
            >
              <div className="flex items-start justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 min-w-0">
                  <GitBranch className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  <span className="text-sm font-semibold text-white truncate">{p.name}</span>
                </div>
                <div className={cn('flex-shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded border capitalize', p.lastRunStatus ? STATUS_COLOR[p.lastRunStatus] : STATUS_COLOR.pending)}>
                  {p.lastRunStatus ?? 'no runs'}
                </div>
              </div>
              <div className="text-[11px] text-slate-500 mb-3">{p.repoFullName} · {p.branch}</div>
              <div className="flex items-center gap-2 flex-wrap">
                {p.triggerOn.map(t => (
                  <span key={t} className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700/50">{TRIGGER_LABEL[t] ?? t}</span>
                ))}
                {p.schedule && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700/50">⏰ {p.schedule}</span>
                )}
              </div>
              <div className="flex items-center justify-between mt-3">
                <span className="text-[10px] text-slate-600">{p.lastRunAt ? `Last run ${timeAgo(p.lastRunAt)}` : 'Never run'}</span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={e => { e.stopPropagation(); triggerManual(p.id) }}
                    disabled={!p.enabled || triggeringId === p.id || Boolean(editProblem(p))}
                    className="text-slate-500 hover:text-emerald-400 transition-colors disabled:opacity-40 disabled:cursor-not-allowed" title={editProblem(p) ?? (!p.enabled ? 'Enable this pipeline before triggering a run' : triggeringId === p.id ? 'Starting run…' : 'Trigger manual run')}>
                    <Play className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={e => { e.stopPropagation(); openEditModal(p) }}
                    disabled={Boolean(editProblem(p))}
                    className="text-slate-500 hover:text-blue-400 transition-colors disabled:opacity-40 disabled:cursor-not-allowed" title={editProblem(p) ?? 'Edit pipeline'}>
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={e => { e.stopPropagation(); toggleEnabled(p.id, p.enabled) }}
                    disabled={Boolean(editProblem(p))}
                    className={cn('transition-colors disabled:opacity-40 disabled:cursor-not-allowed', p.enabled ? 'text-emerald-400 hover:text-slate-400' : 'text-slate-600 hover:text-emerald-400')}
                    title={editProblem(p) ?? (p.enabled ? 'Disable' : 'Enable')}
                  >
                    {p.enabled ? <ToggleRight className="w-4 h-4" /> : <ToggleLeft className="w-4 h-4" />}
                  </button>
                  <button
                    onClick={e => { e.stopPropagation(); deletePipeline(p.id, p.name) }}
                    disabled={Boolean(me) && !isAdmin}
                    className="text-slate-600 hover:text-red-400 transition-colors disabled:opacity-40 disabled:cursor-not-allowed" title={me && !isAdmin ? 'Only admins can delete pipelines' : 'Delete pipeline'}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))}
          {pipelines && visiblePipelines.length === 0 && !pipelinesError && (
            <div className="bg-[#0d1117] border border-slate-800/60 rounded-xl p-8 text-center text-sm text-slate-600">
              {repositoryFilter ? 'No pipelines are configured for this repository.' : 'No pipelines yet. Add a repository to create one.'}
            </div>
          )}
          {!pipelines && !pipelinesError && <div className="p-8 text-center text-sm text-slate-600">Loading pipelines…</div>}
        </div>

        {/* Detail panel */}
        <div className="xl:col-span-2">
          {selected ? (
            <div className="bg-[#0d1117] border border-slate-800/60 rounded-xl p-5">
              <div className="flex items-center gap-3 mb-5">
                <div className="w-9 h-9 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                  <GitBranch className="w-4 h-4 text-emerald-400" />
                </div>
                <div>
                  <div className="text-sm font-bold text-white">{selected.name}</div>
                  <div className="text-[11px] text-slate-500">{selected.repoFullName} · {selected.branch}</div>
                </div>
                <div className={cn('ml-auto text-[10px] font-bold px-2 py-1 rounded border capitalize', selected.enabled ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20' : 'text-slate-500 bg-slate-800 border-slate-700')}>
                  {selected.enabled ? 'Enabled' : 'Disabled'}
                </div>
              </div>

              {/* Stages */}
              {selected.executionMode !== 'jenkinsfile' && selected.definitionSource === 'repo' && (
                <div className="mb-3 text-[11px] text-slate-400">
                  Stages are defined in <span className="font-mono text-emerald-300">{selected.definitionPath ?? '.vyncicd.yml'}</span> in the repository and resolved at each run.
                </div>
              )}
              {selected.runsOn?.length ? (
                <div className="mb-3 text-[11px] text-slate-400">Runs on runners labelled <span className="font-mono text-slate-200">{selected.runsOn.join(', ')}</span>{selected.executor === 'kubernetes' ? ' · Kubernetes build pods' : ''}</div>
              ) : selected.executor === 'kubernetes' ? <div className="mb-3 text-[11px] text-slate-400">Runs as Kubernetes build pods</div> : null}
              {selected.executionMode !== 'jenkinsfile' && selected.definitionSource !== 'repo' && <div className="mb-5">
                <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-3">Stages</div>
                <div className="flex flex-wrap gap-2 items-center">
                  {selected.stages.map((stage, i) => (
                    <div key={stage.name} className="flex items-center gap-1">
                      <div className="bg-slate-800 border border-slate-700/60 rounded-lg px-3 py-1.5 text-xs">
                        <div className="font-medium text-white">{stage.name}</div>
                        <div className="text-[10px] text-slate-500 capitalize">{stage.type}</div>
                        {stage.environment && <div className="text-[10px] text-emerald-400">→ {stage.environment}</div>}
                      </div>
                      {i < selected.stages.length - 1 && <ChevronRight className="w-3 h-3 text-slate-600" />}
                    </div>
                  ))}
                </div>
              </div>}
              {selected.executionMode === 'jenkinsfile' && (
                <div className="mb-5 grid grid-cols-2 gap-3">
                  <div className="bg-slate-900/50 rounded-lg p-3"><div className="text-[10px] text-slate-500 mb-1">Execution</div><div className="text-xs text-white">Jenkinsfile via Jenkins</div></div>
                  <div className="bg-slate-900/50 rounded-lg p-3"><div className="text-[10px] text-slate-500 mb-1">Jenkins job</div><div className="text-xs text-white font-mono truncate">{selected.jenkinsJob}</div></div>
                  <div className="bg-slate-900/50 rounded-lg p-3"><div className="text-[10px] text-slate-500 mb-1">Jenkinsfile</div><div className="text-xs text-white font-mono truncate">{selected.jenkinsfilePath ?? 'Jenkinsfile'}</div></div>
                </div>
              )}

              <DeployTargetPanel pipelineId={selected.id} />

              {(selected.executionMode ?? 'native') === 'native' && (
                <div className="mb-5 bg-slate-900/50 rounded-lg p-3">
                  <SecretsPanel scope="pipeline" scopeId={selected.id} hint="Injected as environment variables into every stage and masked in logs. Editors and admins." />
                </div>
              )}

              {/* Config */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {[
                  { label: 'Trigger on', value: selected.triggerOn.map(t => TRIGGER_LABEL[t] ?? t).join(', ') },
                  { label: 'Environments', value: selected.environments.join(', ') || 'None' },
                  { label: 'Last run', value: selected.lastRunAt ? timeAgo(selected.lastRunAt) : 'Never' },
                  { label: 'Schedule', value: selected.schedule ?? 'Not scheduled' },
                  { label: 'Created', value: timeAgo(selected.createdAt) },
                  { label: 'Updated', value: timeAgo(selected.updatedAt) },
                ].map(item => (
                  <div key={item.label} className="bg-slate-900/50 rounded-lg p-3">
                    <div className="text-[10px] text-slate-500 mb-1">{item.label}</div>
                    <div className="text-xs text-white font-medium truncate">{item.value}</div>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap gap-3 text-xs">
                <a href={pipelineRunHref(selected.id, selected.lastRunId)} className="text-emerald-400 hover:text-emerald-300 underline">
                  {selected.lastRunId ? 'View latest run' : 'View run history'}
                </a>
                {selected.executionMode === 'argocd' && selected.argoCdApplication && <span className="text-slate-500">Argo CD sync occurs when a run is triggered.</span>}
              </div>
            </div>
          ) : (
            <div className="bg-[#0d1117] border border-dashed border-slate-800 rounded-xl p-12 text-center">
              <GitBranch className="w-8 h-8 text-slate-700 mx-auto mb-3" />
              <p className="text-sm text-slate-600">Select a pipeline to view details</p>
            </div>
          )}
        </div>
      </div>

      {/* New Pipeline Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="bg-[#0d1117] border border-slate-700/60 rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl">
            {/* Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
              <div className="text-sm font-bold text-white">{editingId ? 'Edit Pipeline' : 'New Pipeline'}</div>
              <button onClick={() => { setShowModal(false); setEditingId(null) }} className="text-slate-500 hover:text-white"><X className="w-4 h-4" /></button>
            </div>

            <div className="overflow-y-auto flex-1 p-5 space-y-5">
              {/* Basic fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Pipeline name *</label>
                  <input
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                    placeholder="bye-service CI"
                    value={form.name}
                    onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Repository *</label>
                  <select
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                    value={form.repoId}
                    onChange={e => setForm(f => ({ ...f, repoId: e.target.value }))}
                  >
                    <option value="">— select —</option>
                    {repos.map(r => <option key={r.id} value={r.id}>{r.fullName}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Branch *</label>
                  <input
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                    placeholder="main"
                    value={form.branch}
                    onChange={e => setForm(f => ({ ...f, branch: e.target.value }))}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Schedule (cron, settings timezone, default UTC)</label>
                  <input
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                    placeholder="0 2 * * 1-5  (empty = not scheduled)"
                    value={form.schedule}
                    onChange={e => setForm(f => ({ ...f, schedule: e.target.value }))}
                  />
                </div>
              </div>

              <div className="space-y-3">
                <label className="block text-[11px] text-slate-400">Execution mode *</label>
                <select
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500"
                  value={form.executionMode}
                  onChange={e => setForm(f => ({ ...f, executionMode: e.target.value as 'native' | 'jenkinsfile' | 'argocd' }))}
                >
                  <option value="native">Native VynCICD stages</option>
                  <option value="jenkinsfile">Jenkinsfile via Jenkins</option>
                  <option value="argocd">Argo CD GitOps deployment</option>
                </select>
                {form.executionMode === 'jenkinsfile' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500" placeholder="Jenkins job, e.g. team/api-build" value={form.jenkinsJob} onChange={e => setForm(f => ({ ...f, jenkinsJob: e.target.value }))} />
                    <input className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500" placeholder="Jenkinsfile path" value={form.jenkinsfilePath} onChange={e => setForm(f => ({ ...f, jenkinsfilePath: e.target.value }))} />
                    <textarea className="sm:col-span-2 bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500 resize-none" rows={3} placeholder="Optional parameters, one KEY=VALUE per line" value={form.jenkinsParameters} onChange={e => setForm(f => ({ ...f, jenkinsParameters: e.target.value }))} />
                  </div>
                )}
                {form.executionMode === 'argocd' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500" placeholder="Argo CD application, e.g. argocd-nginx-test" value={form.argoCdApplication} onChange={e => setForm(f => ({ ...f, argoCdApplication: e.target.value }))} />
                    <input className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500" placeholder="Argo CD project" value={form.argoCdProject} onChange={e => setForm(f => ({ ...f, argoCdProject: e.target.value }))} />
                  </div>
                )}
              </div>

              {form.executionMode === 'native' && (
                <PipelineDefinitionFields value={engine} onChange={setEngine} repoId={form.repoId} branch={form.branch} />
              )}

              {/* Stages */}
              {form.executionMode === 'native' && !fromRepo && <div className="grid grid-cols-5 gap-2">
                <input
                  className="col-span-2 bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                  placeholder="extends: pipeline-template@^1 (optional)"
                  value={templateForm.extends}
                  onChange={e => setTemplateForm(t => ({ ...t, extends: e.target.value }))}
                />
                <input
                  className="col-span-3 bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500 disabled:opacity-50"
                  placeholder="with: key=value, key2=value2"
                  disabled={!templateForm.extends.trim()}
                  value={templateForm.with}
                  onChange={e => setTemplateForm(t => ({ ...t, with: e.target.value }))}
                />
              </div>}
              {form.executionMode === 'native' && !fromRepo && <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Stages</span>
                  <button onClick={addStage} className="text-[11px] text-emerald-400 hover:text-emerald-300 flex items-center gap-1">
                    <Plus className="w-3 h-3" /> Add stage
                  </button>
                </div>
                <div className="space-y-2">
                  {stages.map((stage, i) => (
                    <div key={i} className="bg-slate-900/60 border border-slate-800 rounded-xl p-3 space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          className="flex-1 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                          placeholder="stage name"
                          value={stage.name}
                          onChange={e => updateStage(i, { name: e.target.value })}
                        />
                        <select
                          className="bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-emerald-500"
                          value={stage.type}
                          onChange={e => updateStage(i, {
                            type: e.target.value as PipelineStage['type'],
                            ...(e.target.value !== 'build' ? { sbom: undefined, sign: undefined, provenance: undefined, images: undefined } : {}),
                          })}
                        >
                          {STAGE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                        </select>
                        <button onClick={() => removeStage(i)} className="text-slate-600 hover:text-red-400"><Trash2 className="w-3.5 h-3.5" /></button>
                      </div>

                      {(stage.type === 'run' || stage.type === 'test' || stage.type === 'build') && (
                        <textarea
                          className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-300 font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500 resize-none"
                          rows={2}
                          placeholder="shell command"
                          value={stage.run ?? ''}
                          onChange={e => updateStage(i, { run: e.target.value })}
                        />
                      )}

                      {stage.type === 'build' && <SupplyChainStageFields stage={stage} onChange={patch => updateStage(i, patch)} />}

                      {stage.type === 'scan' && (
                        <input
                          className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                          placeholder="image (leave blank to use ${IMAGE})"
                          value={stage.image ?? ''}
                          onChange={e => updateStage(i, { image: e.target.value })}
                        />
                      )}

                      {stage.type === 'deploy' && (() => {
                        const target = environments.find(e => e.name === stage.environment)
                        return (
                        <div className="space-y-2">
                          <select
                            className="w-full bg-slate-800 border border-emerald-700/50 rounded-lg px-2 py-1 text-xs text-emerald-300 focus:outline-none focus:border-emerald-500"
                            value={stage.environment ?? ''}
                            onChange={e => updateStage(i, { environment: e.target.value || undefined })}
                          >
                            <option value="">— select environment —</option>
                            {environments.map(env => (
                              <option key={env.id} value={env.name} disabled={env.deployReady === false}>
                                {env.name} → {env.clusterName ?? 'no cluster'}{env.protected ? ' (protected)' : ''}{env.deployReady === false ? ' — not deployable' : ''}
                              </option>
                            ))}
                            {stage.environment && !target && <option value={stage.environment} disabled>{stage.environment} (not found)</option>}
                          </select>
                          <p className={cn('text-[10px]', target?.deployReady ? 'text-slate-500' : 'text-amber-400')}>
                            {!stage.environment
                              ? 'A deploy stage must target an environment; its cluster is used, the manifest sets the namespace.'
                              : !target
                                ? `Environment "${stage.environment}" does not exist — create it under Environments or pick another.`
                                : target.deployReady
                                  ? `Deploys to cluster ${target.clusterName}; namespace comes from the manifest.`
                                  : target.deployProblem}
                          </p>
                          <select
                            className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-emerald-500"
                            value={stage.deployTool ?? 'kubectl'}
                            onChange={e => updateStage(i, {
                              deployTool: e.target.value === 'kubectl' ? undefined : e.target.value as DeployTool,
                              ...(e.target.value !== 'kubectl' ? { strategy: undefined, blueGreen: undefined, canary: undefined } : {}),
                            })}
                          >
                            <option value="kubectl">kubectl — apply the inline manifest</option>
                            <option value="helm">helm — upgrade --install a chart</option>
                            <option value="kustomize">kustomize — kubectl apply -k an overlay</option>
                          </select>
                          {(stage.deployTool ?? 'kubectl') === 'kubectl' && (
                          <textarea
                            className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-300 font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500 resize-none"
                            rows={4}
                            placeholder="Kubernetes manifest YAML"
                            value={stage.manifest ?? ''}
                            onChange={e => updateStage(i, { manifest: e.target.value })}
                          />
                          )}
                          {stage.deployTool === 'helm' && <HelmStageFields stage={stage} onChange={patch => updateStage(i, patch)} />}
                          {stage.deployTool === 'kustomize' && (
                            <>
                              <input
                                className={STAGE_INPUT}
                                placeholder="overlay directory, e.g. k8s/overlays/{{env}}"
                                value={stage.overlay ?? ''}
                                onChange={e => updateStage(i, { overlay: e.target.value })}
                              />
                              <p className="text-[10px] text-slate-500">Applied with <code>kubectl apply -k</code>; <code>{'{{env}}'}</code> becomes the environment name. Promotions and rollbacks pin the recorded image digests.</p>
                            </>
                          )}
                          <DeployStrategyFields stage={stage} onChange={patch => updateStage(i, patch)} />
                        </div>
                        )
                      })()}

                      <input
                        className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-300 placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                        placeholder="needs (optional, comma separated stage names; any value switches the pipeline to parallel DAG mode)"
                        value={(stage.dependsOn ?? []).join(', ')}
                        onChange={e => {
                          const raw = e.target.value
                          updateStage(i, { dependsOn: raw.trim() ? raw.split(',').map(v => v.trim()) : undefined })
                        }}
                      />
                      <div className="flex gap-2">
                        <input
                          className="w-2/5 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-300 font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                          placeholder="uses: template@^1 (optional)"
                          value={stage.uses ?? ''}
                          onChange={e => updateStage(i, { uses: e.target.value || undefined })}
                        />
                        {stage.uses && (
                          <input
                            key={`with-${i}-${stage.uses}`}
                            className="flex-1 bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-300 font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500"
                            placeholder="with: key=value, key2=value2"
                            defaultValue={formatTemplateInputs(stage.with)}
                            onBlur={e => updateStage(i, { with: parseTemplateInputs(e.target.value) })}
                          />
                        )}
                      </div>
                      {stage.uses && <p className="text-[10px] text-slate-500">This entry expands into the template&apos;s stages (named <span className="font-mono">{stage.name || 'name'}-&lt;stage&gt;</span>); its type and command are ignored.</p>}
                    </div>
                  ))}
                </div>
              </div>}

              <div>
                <span className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Triggers, ownership and notifications</span>
                <PipelineEventsFields value={events} onChange={setEvents} isAdmin={isAdmin} />
              </div>

              {error && <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{error}</p>}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-slate-800">
              <button onClick={() => { setShowModal(false); setEditingId(null) }} className="px-4 py-2 rounded-lg text-xs text-slate-400 hover:text-white transition-colors">Cancel</button>
              <button
                onClick={editingId ? savePipeline : createPipeline}
                disabled={saving}
                className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white text-xs font-bold transition-colors"
              >
                {saving ? 'Saving…' : editingId ? 'Save Changes' : 'Create Pipeline'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function PipelinesPage() {
  return <Suspense fallback={<div className="p-8 text-center text-sm text-slate-600">Loading pipelines…</div>}><PipelinesPageContent /></Suspense>
}
