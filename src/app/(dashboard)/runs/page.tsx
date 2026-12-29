'use client'

import useSWR from 'swr'
import { Fragment, Suspense, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { CheckCircle, XCircle, Clock, RefreshCw, ChevronDown, ChevronRight, Download, Search, Filter, ShieldCheck } from 'lucide-react'
import { timeAgo, duration, cn, exportCsv } from '@/lib/utils'
import type { PipelineRun, StageRun } from '@/lib/data-store'
import { fetchJson, fetchList } from '@/lib/fetch-json'
import { RunArtifacts, StageGraph, StageTestReport } from '@/components/RunEngineDetails'
import { RunSupplyChain } from '@/components/SupplyChainPanel'


const STATUS_COLOR: Record<string, string> = {
  success:   'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
  failed:    'text-red-400 bg-red-500/10 border-red-500/20',
  running:   'text-blue-400 bg-blue-500/10 border-blue-500/20',
  pending:   'text-slate-400 bg-slate-500/10 border-slate-700/30',
  cancelled: 'text-slate-500 bg-slate-800/40 border-slate-700/30',
  skipped:   'text-slate-600 bg-slate-800/30 border-slate-800/30',
  awaiting_approval: 'text-amber-400 bg-amber-500/10 border-amber-500/20',
}
const STATUS_ICON: Record<string, React.ReactNode> = {
  success:   <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />,
  failed:    <XCircle className="w-3.5 h-3.5 text-red-400" />,
  running:   <RefreshCw className="w-3.5 h-3.5 text-blue-400 animate-spin" />,
  pending:   <Clock className="w-3.5 h-3.5 text-slate-500" />,
  skipped:   <Clock className="w-3.5 h-3.5 text-slate-700" />,
  cancelled: <XCircle className="w-3.5 h-3.5 text-slate-600" />,
  awaiting_approval: <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />,
}

function statusLabel(status: string) {
  return status.replace(/_/g, ' ')
}

function ApprovalPanel({ run, onDecided }: { run: PipelineRun; onDecided?: () => void }) {
  const stage = run.stages.find(s => s.approval?.status === 'pending')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const { data: me } = useSWR<{ email: string; role: string }>('/api/auth/me', fetchJson)
  if (run.status !== 'awaiting_approval' || !stage?.approval) return null
  // Mirrors lib/approvals canApprove using the approver snapshot (listed emails plus approver-team members).
  const allowed = !me || (stage.approval.approvers.length
    ? stage.approval.approvers.includes(me.email.trim().toLowerCase())
    : me.role === 'admin')
  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true)
    setMessage('')
    try {
      await fetchJson(`/api/runs/${encodeURIComponent(run.id)}/approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, comment }),
      })
      onDecided?.()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Approval failed.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mb-4 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 space-y-2">
      <div className="font-semibold">Stage &quot;{stage.name}&quot; is waiting for approval</div>
      <div className="text-amber-300/80">{stage.approval.reason}. Approvers: {stage.approval.approvers.length ? stage.approval.approvers.join(', ') : 'any admin'}.</div>
      <input
        value={comment} onChange={e => setComment(e.target.value)} maxLength={500}
        placeholder="Comment (optional)" aria-label="Approval comment"
        className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-800 text-white placeholder-slate-600"
      />
      <div className="flex gap-2">
        <button disabled={busy || !allowed} onClick={() => decide('approve')} className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-50">Approve</button>
        <button disabled={busy || !allowed} onClick={() => decide('reject')} className="px-3 py-1.5 rounded bg-red-600/80 hover:bg-red-500 text-white font-semibold disabled:opacity-50">Reject</button>
      </div>
      {!allowed && <p className="text-amber-300/70">You are not an approver for this stage.</p>}
      {message && <p role="alert" className="text-red-400">{message}</p>}
    </div>
  )
}

function StageDetail({ stage }: { stage: StageRun }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="border border-slate-800/60 rounded-lg overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-3 px-3 py-2 hover:bg-slate-800/20 transition-colors text-left"
      >
        {STATUS_ICON[stage.status] ?? STATUS_ICON.pending}
        <span className="text-xs font-medium text-white flex-1">{stage.name}</span>
        <span className={cn('text-[10px] font-bold px-1.5 py-0.5 rounded border capitalize', STATUS_COLOR[stage.status])}>{stage.status}</span>
        {stage.durationMs ? <span className="text-[10px] text-slate-500 w-12 text-right">{duration(stage.durationMs)}</span> : null}
        {stage.retries > 0 && <span className="text-[10px] text-yellow-400">↺{stage.retries}</span>}
        {stage.testReport && <span className={cn('text-[10px]', stage.testReport.failed ? 'text-red-400' : 'text-emerald-400')}>{stage.testReport.passed}/{stage.testReport.tests} tests</span>}
        {open ? <ChevronDown className="w-3 h-3 text-slate-500" /> : <ChevronRight className="w-3 h-3 text-slate-500" />}
      </button>
      {open && (
        <div className="bg-slate-950/80 border-t border-slate-800/40 p-3">
          <StageTestReport stage={stage} />
          {stage.logs.length === 0 && <p className="text-xs text-slate-500">No stage logs recorded.</p>}
          {stage.logs.map((log, i) => (
            <div key={i} className="text-[11px] font-mono text-slate-400 leading-relaxed">{log}</div>
          ))}
        </div>
      )}
    </div>
  )
}

function isLoopbackUrl(url?: string) {
  try { return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(new URL(url ?? '').hostname) } catch { return false }
}

function ExternalLink({ href, label }: { href?: string; label: string }) {
  if (!href) return null
  if (isLoopbackUrl(href)) return <span className="ml-3 text-slate-400" title={href}>{label}: only reachable on the server</span>
  return <a href={href} target="_blank" rel="noreferrer" className="ml-3 underline hover:text-white">{label}</a>
}

function JenkinsConsole({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false)
  const { data, error, isLoading } = useSWR<{ consoleText: string }>(open ? `/api/runs/${encodeURIComponent(runId)}/jenkins` : null, fetchJson)
  const lines = (data?.consoleText ?? '').trimEnd().split('\n')
  return (
    <div className="mt-2">
      <button onClick={() => setOpen(v => !v)} className="flex items-center gap-1 text-xs text-blue-300 hover:text-white">
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />} Jenkins console output
      </button>
      {open && (
        <pre className="mt-2 max-h-96 overflow-auto bg-slate-950/80 border border-slate-800/40 rounded-lg p-3 text-[11px] font-mono text-slate-400 whitespace-pre-wrap">
          {isLoading ? 'Loading…' : error ? 'Jenkins console could not be loaded.' : data?.consoleText ? lines.slice(-300).join('\n') : 'No console output recorded.'}
        </pre>
      )}
    </div>
  )
}

function CancelRunButton({ run, onCancelled }: { run: PipelineRun; onCancelled?: () => void }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const { data: me } = useSWR<{ role: string }>('/api/auth/me', fetchJson)
  if (!['pending', 'running', 'awaiting_approval'].includes(run.status) || !me || me.role === 'viewer') return null
  async function cancel() {
    if (!window.confirm('Cancel this run? Running build pods are deleted and remaining stages will not run.')) return
    setBusy(true)
    setMessage('')
    try {
      await fetchJson(`/api/runs/${encodeURIComponent(run.id)}/cancel`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
      onCancelled?.()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Cancel failed.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="inline-flex items-center gap-2 ml-4 mb-4">
      <button type="button" disabled={busy} onClick={cancel} className="text-xs px-2 py-1 rounded border border-red-700/60 text-red-300 hover:bg-red-900/30 disabled:opacity-50">
        {busy ? 'Cancelling…' : 'Cancel run'}
      </button>
      {message && <span role="alert" className="text-xs text-red-400">{message}</span>}
    </span>
  )
}

function RunDetail({ run, onChanged }: { run: PipelineRun; onChanged?: () => void }) {
  const external = run.executionMode === 'jenkinsfile' || run.executionMode === 'argocd'
  const argoAppUrl = run.argoCdUrl && run.argoCdApplication?.trim()
    ? `${run.argoCdUrl.replace(/\/$/, '')}/applications/${encodeURIComponent(run.argoCdApplication.trim())}`
    : run.argoCdUrl
  return (
    <div className="bg-[#0d1117] border border-emerald-500/30 rounded-xl p-5 mt-2">
      <div className="text-[10px] text-slate-500 mb-2">Run ID · <span className="font-mono text-slate-300 select-all">{run.id}</span></div>
      <Link href={`/security?runId=${encodeURIComponent(run.id)}`} className="inline-block text-xs text-emerald-400 hover:underline mb-4">
        View security findings for this run
      </Link>
      <Link href={`/pipelines?pipelineId=${encodeURIComponent(run.pipelineId)}`} className="inline-block text-xs text-emerald-400 hover:underline ml-4 mb-4">View pipeline</Link>
      {!external && <CancelRunButton run={run} onCancelled={onChanged} />}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
        {[
          { label: 'Repository', value: run.repoFullName },
          { label: 'Branch', value: run.branch },
          { label: 'Commit', value: run.commit.slice(0, 8) },
          { label: 'Author', value: run.author },
          { label: 'Trigger', value: run.trigger },
          { label: 'Duration', value: run.durationMs != null ? duration(run.durationMs) : ['pending', 'running'].includes(run.status) ? 'In progress' : 'Not recorded' },
        ].map(item => (
          <div key={item.label} className="bg-slate-900/40 rounded-lg p-2.5">
            <div className="text-[10px] text-slate-500 mb-0.5">{item.label}</div>
            <div className="text-xs text-white font-mono truncate">{item.value}</div>
          </div>
        ))}
      </div>
      {run.commitMessage && (
        <div className="text-xs text-slate-400 bg-slate-900/40 rounded-lg px-3 py-2 mb-4 font-mono">{run.commitMessage}</div>
      )}
      {run.pullRequest && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-slate-300">
          <span>
            Pull request #{run.pullRequest.number}
            {run.pullRequest.title ? `: ${run.pullRequest.title}` : ''} → <span className="font-mono">{run.pullRequest.targetBranch}</span>
          </span>
          {run.pullRequest.url && /^https?:\/\//i.test(run.pullRequest.url) && (
            <a href={run.pullRequest.url} target="_blank" rel="noreferrer" className="text-emerald-400 underline hover:text-emerald-300">Open</a>
          )}
        </div>
      )}
      {run.untrusted && (
        <div className="mb-4 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300">
          Untrusted fork build{run.pullRequest?.sourceRepo ? ` from ${run.pullRequest.sourceRepo}` : ''}: vault secrets were withheld and deploy stages were skipped.
        </div>
      )}
      {run.error && (
        <div className="mb-4 p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400">{run.error}</div>
      )}
      <ApprovalPanel run={run} onDecided={onChanged} />
      {(run.claimedBy || run.runsOn?.length || run.definitionSource === 'repo' || run.templates?.length) && (
        <div className="mb-4 text-[11px] text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
          {run.definitionSource === 'repo' && <span>Definition: <span className="font-mono text-slate-300">{run.definitionPath ?? '.vyncicd.yml'}</span> from the repository</span>}
          {run.templates?.length ? <span>Templates: <span className="font-mono text-slate-300">{run.templates.join(', ')}</span></span> : null}
          {run.runsOn?.length ? <span>Runs on: <span className="font-mono text-slate-300">{run.runsOn.join(', ')}</span></span> : null}
          {run.claimedBy && <span>Runner: <span className="font-mono text-slate-300">{run.claimedBy}</span></span>}
        </div>
      )}
      {!external && <StageGraph run={run} />}
      {!external && <RunArtifacts run={run} />}
      {!external && <RunSupplyChain run={run} />}
      {run.executionMode === 'jenkinsfile' && (
        <div className="mb-4 p-3 rounded-lg bg-blue-500/10 border border-blue-500/20 text-xs text-blue-300">
          Jenkinsfile pipeline{run.jenkinsBuildNumber != null ? ` · build #${run.jenkinsBuildNumber}` : ''}
          {run.jenkinsBuildUrl && <ExternalLink href={run.jenkinsBuildUrl} label="Open Jenkins" />}
        </div>
      )}
      {run.executionMode === 'argocd' && (
        <div className="mb-4 p-3 rounded-lg bg-cyan-500/10 border border-cyan-500/20 text-xs text-cyan-300">
          Argo CD application: <span className="font-mono">{run.argoCdApplication?.trim() || 'Not recorded'}</span>
          <span className="ml-3">Sync: {run.argoCdSyncStatus ?? 'Pending'}</span>
          <span className="ml-3">Health: {run.argoCdHealthStatus ?? 'Pending'}</span>
          <ExternalLink href={argoAppUrl} label="Open Argo CD" />
          {!run.argoCdApplication?.trim() && <p className="mt-2 text-amber-400">This run cannot be refreshed without its saved Argo CD application reference. Its recorded status has not been changed.</p>}
        </div>
      )}
      {run.aiTriage && (
        <div className="mb-4 p-3 rounded-lg bg-violet-500/10 border border-violet-500/20">
          <div className="text-[10px] font-bold text-violet-400 uppercase tracking-wider mb-1">🤖 AI Triage</div>
          <div className="text-xs text-slate-300">{run.aiTriage}</div>
        </div>
      )}
      <div className="space-y-2">
        <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Stages</div>
        {run.stages.length === 0 && external && (
          <p className="text-xs text-slate-500">
            {run.executionMode === 'argocd'
              ? 'This pipeline runs in Argo CD, which syncs the application; there are no VynCICD stages. Sync and health status are shown above.'
              : 'This pipeline runs in Jenkins; its stages are defined in the Jenkinsfile. Use the console output below or open the build in Jenkins.'}
          </p>
        )}
        {run.stages.length === 0 && !external && <p className="text-xs text-slate-500">No stages recorded.</p>}
        {run.stages.map(stage => <StageDetail key={stage.name} stage={stage} />)}
        {run.executionMode === 'jenkinsfile' && run.jenkinsBuildUrl && <JenkinsConsole runId={run.id} />}
      </div>
    </div>
  )
}

function RunsContent() {
  const params = useSearchParams()
  const focusedRunId = params.get('runId')
  const pipelineId = params.get('pipelineId')
  const from = params.get('from')
  const date = params.get('date')
  const [statusFilter, setStatusFilter] = useState('all')
  const query = new URLSearchParams({ limit: '500' })
  if (pipelineId) query.set('pipelineId', pipelineId)
  if (from) query.set('from', from)
  if (date) query.set('date', date)
  if (statusFilter !== 'all') query.set('status', statusFilter)
  const { data: runs = [], error, isLoading, mutate } = useSWR<PipelineRun[]>(`/api/runs?${query}`, fetchList, { refreshInterval: 15000 })
  const { data: focusedRun, error: focusedError, isLoading: focusedLoading, mutate: mutateFocused } = useSWR<PipelineRun>(
    focusedRunId ? `/api/runs/${encodeURIComponent(focusedRunId)}` : null, fetchJson, { refreshInterval: 15000 }
  )
  const [search, setSearch] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [pollError, setPollError] = useState('')
  const activeRuns = runs.filter(item =>
    ['jenkinsfile', 'argocd'].includes(item.executionMode ?? '')
    && !['success', 'failed', 'cancelled'].includes(item.status)
  )
  const incompleteRuns = activeRuns.filter(run => run.executionMode === 'argocd' && !run.argoCdApplication?.trim())
  const refreshableRuns = activeRuns.filter(run => !incompleteRuns.includes(run))
  const pollTargets = useRef<PipelineRun[]>([])
  pollTargets.current = refreshableRuns
  const pollKey = JSON.stringify(refreshableRuns.map(run => [run.id, run.executionMode]))

  useEffect(() => {
    setStatusFilter(params.get('status') ?? 'all')
  }, [params])

  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    setPollError('')
    if (pollTargets.current.length === 0) return
    const poll = async () => {
      const results = await Promise.allSettled(pollTargets.current.map(run => {
        const endpoint = run.executionMode === 'argocd' ? 'argocd' : 'jenkins'
        return fetchJson(`/api/runs/${encodeURIComponent(run.id)}/${endpoint}`)
      }))
      if (disposed) return
      const failures = results.filter(result => result.status === 'rejected').length
      setPollError(failures ? `Unable to refresh ${failures} external run(s). Displayed results for those runs may be stale.` : '')
      if (results.some(result => result.status === 'fulfilled')) {
        try {
          await mutate()
        } catch {
          if (!disposed) setPollError('External status was refreshed, but the run list could not be reloaded.')
        }
      }
      if (!disposed) timer = window.setTimeout(poll, 5000)
    }
    void poll()
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [pollKey, mutate])

  const filtered = runs.filter(r => {
    const matchStatus = statusFilter === 'all' || (statusFilter === 'completed' ? r.status === 'success' || r.status === 'failed' : r.status === statusFilter)
    const q = search.toLowerCase()
    const matchSearch = !q || r.repoFullName.toLowerCase().includes(q) || r.pipelineName.toLowerCase().includes(q) || r.branch.toLowerCase().includes(q) || r.commit.startsWith(q) || r.author.toLowerCase().includes(q)
    return matchStatus && matchSearch
  })

  return (
    <div className="space-y-4 max-w-screen-2xl">
      {error && <p role="alert" className="text-sm text-red-400">Unable to load runs. Refresh to retry; displayed results may be stale.</p>}
      {pollError && <p role="alert" className="text-sm text-red-400">{pollError}</p>}
      {incompleteRuns.length > 0 && <div role="alert" className="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-300">
        <p>These Argo CD runs have no saved application reference and cannot be refreshed. Their recorded statuses are unchanged.</p>
        <ul className="mt-2 space-y-1">
          {incompleteRuns.map(run => <li key={run.id}>
            <Link href={`/runs?runId=${encodeURIComponent(run.id)}`} className="underline">{run.pipelineName} · {run.id.slice(0, 8)}</Link>
            {' — '}<Link href={`/pipelines?pipelineId=${encodeURIComponent(run.pipelineId)}`} className="underline">Review pipeline configuration</Link> before starting another run.
          </li>)}
        </ul>
      </div>}
      {(pipelineId || from || date) && <p className="text-xs text-slate-400">
        Filtered to {pipelineId ? `pipeline ${pipelineId}` : 'all pipelines'}{from ? ` since ${from}` : ''}{date ? ` on ${date} (UTC)` : ''}.
        {' '}<Link href="/runs" className="text-emerald-400 underline">Clear source filters</Link>
      </p>}
      <p className="text-xs text-slate-500">Showing up to 500 matching retained runs.</p>
      {/* Filters */}
      <div className="flex flex-wrap gap-3 items-center">
        <div className="relative flex-1 min-w-48">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search repo, pipeline, branch, commit, author…"
            className="w-full pl-8 pr-4 py-2 text-xs rounded-lg bg-[#0d1117] border border-slate-800 text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Filter className="w-3.5 h-3.5 text-slate-500" />
          {['all', 'completed', 'success', 'failed', 'running', 'pending', 'awaiting_approval', 'cancelled'].map(s => (
            <button
              key={s}
              aria-pressed={statusFilter === s}
              onClick={() => setStatusFilter(s)}
              className={cn(
                'text-[10px] font-bold px-2 py-1 rounded-lg capitalize transition-colors',
                statusFilter === s ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'text-slate-500 hover:text-white border border-slate-800'
              )}
            >{statusLabel(s)}</button>
          ))}
        </div>
        <button onClick={() => mutate()} className="text-xs text-slate-400 hover:text-white">Refresh runs</button>
        <button
          disabled={isLoading || Boolean(error) || filtered.length === 0}
          onClick={() => exportCsv(filtered.map(r => ({ repo: r.repoFullName, pipeline: r.pipelineName, branch: r.branch, commit: r.commit, status: r.status, duration: r.durationMs, started: r.startedAt })), 'runs.csv')}
          className="flex items-center gap-1.5 text-[10px] font-medium text-slate-500 hover:text-white px-3 py-2 rounded-lg border border-slate-800 hover:border-slate-700 transition-colors"
        >
          <Download className="w-3 h-3" /> Export
        </button>
      </div>

      {focusedLoading && <p role="status" className="text-sm text-slate-400">Loading referenced run...</p>}
      {focusedError && <p role="alert" className="text-sm text-red-400">The referenced run could not be loaded. It may have been removed from retained history.</p>}
      {focusedRun && (
        <section className="bg-[#0d1117] border border-emerald-500/30 rounded-xl p-4" aria-label="Referenced pipeline run">
          <div className="text-xs font-semibold text-white mb-3">Referenced run</div>
          <RunDetail run={focusedRun} onChanged={() => { void mutate(); void mutateFocused() }} />
        </section>
      )}

      {/* Table */}
      <div className="bg-[#0d1117] border border-slate-800/60 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800/60">
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Status</th>
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Pipeline / Repo</th>
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider hidden sm:table-cell">Branch / Commit</th>
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider hidden md:table-cell">Author</th>
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider hidden lg:table-cell">Duration</th>
                <th className="text-left px-4 py-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">Started</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/40">
              {filtered.map(run => (
                <Fragment key={run.id}>
                  <tr
                    key={run.id}
                    onClick={() => setExpandedId(expandedId === run.id ? null : run.id)}
                    className="hover:bg-slate-800/20 cursor-pointer transition-colors"
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        {STATUS_ICON[run.status] ?? STATUS_ICON.pending}
                        <span className={cn('font-bold px-1.5 py-0.5 rounded border capitalize text-[10px]', STATUS_COLOR[run.status])}>{statusLabel(run.status)}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <button type="button" aria-expanded={expandedId === run.id} onClick={event => {
                        event.stopPropagation()
                        setExpandedId(expandedId === run.id ? null : run.id)
                      }} className="font-medium text-white hover:underline text-left">{run.pipelineName}</button>
                      <div className="text-slate-500 text-[10px]">{run.repoFullName}</div>
                    </td>
                    <td className="px-4 py-3 hidden sm:table-cell">
                      <div className="text-white font-mono">{run.branch}</div>
                      <div className="text-slate-500 font-mono text-[10px]">{run.commit.slice(0, 8)}</div>
                    </td>
                    <td className="px-4 py-3 hidden md:table-cell text-slate-400">{run.author}</td>
                    <td className="px-4 py-3 hidden lg:table-cell text-slate-400">{run.durationMs ? duration(run.durationMs) : '—'}</td>
                    <td className="px-4 py-3 text-slate-500">{timeAgo(run.startedAt)}</td>
                  </tr>
                  {expandedId === run.id && (
                    <tr key={`${run.id}-detail`}>
                      <td colSpan={6} className="px-4 pb-4">
                        <RunDetail run={run} onChanged={() => void mutate()} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!error && filtered.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-slate-600">{isLoading ? 'Loading runs...' : 'No runs match the current filter.'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default function RunsPage() {
  return <Suspense fallback={<p role="status">Loading runs...</p>}><RunsContent /></Suspense>
}
