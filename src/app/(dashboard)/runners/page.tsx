'use client'

import useSWR from 'swr'
import { useState } from 'react'
import { Server, Trash2 } from 'lucide-react'
import { fetchJson } from '@/lib/fetch-json'
import { cn, timeAgo } from '@/lib/utils'

interface RunnerView {
  id: string
  hostname: string
  labels: string[]
  version?: string
  capacity: number
  running: number
  lastSeen: string
  registeredAt: string
  online: boolean
}

export default function RunnersPage() {
  const { data, error, mutate } = useSWR<{ runners: RunnerView[]; onlineWindowMs: number }>('/api/runners', fetchJson, { refreshInterval: 10000 })
  const [actionError, setActionError] = useState('')
  const runners = data?.runners ?? []

  const remove = async (id: string) => {
    if (!confirm(`Remove runner "${id}" from the list? A runner that is still running re-registers on its next heartbeat.`)) return
    setActionError('')
    try {
      await fetchJson(`/api/runners?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      await mutate()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Runner could not be removed.')
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500">
        Runners register via heartbeat every 15 seconds and are shown offline after {Math.round((data?.onlineWindowMs ?? 60000) / 1000)} seconds of silence.
        Pipelines with <span className="font-mono">runsOn</span> labels are only claimed by runners that have every label. Set labels with <span className="font-mono">RUNNER_LABELS</span> on the runner.
      </p>
      {error && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">Runners could not be loaded.</div>}
      {actionError && <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-400">{actionError}</div>}
      {data && runners.length === 0 && (
        <div className="rounded-xl border border-slate-800 bg-[#0d1117] p-6 text-center text-xs text-slate-500">
          No runner has checked in yet. Start the runner agent (<span className="font-mono">src/agent/runner.mjs</span>) with this server&apos;s runner secret.
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {runners.map(r => (
          <div key={r.id} className="rounded-xl border border-slate-800 bg-[#0d1117] p-4 space-y-2">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-slate-400" />
              <span className="text-sm font-semibold text-white truncate flex-1" title={r.id}>{r.id}</span>
              <span className={cn('text-[10px] font-bold px-1.5 py-0.5 rounded border', r.online
                ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20'
                : 'text-slate-500 bg-slate-800/40 border-slate-700/30')}>
                {r.online ? 'online' : 'offline'}
              </span>
              <button onClick={() => remove(r.id)} aria-label={`Remove runner ${r.id}`} className="text-slate-600 hover:text-red-400">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-[11px] text-slate-500 space-y-0.5">
              <div>Host: <span className="font-mono text-slate-300">{r.hostname}</span>{r.version ? <> · v{r.version}</> : null}</div>
              <div>Jobs: <span className="text-slate-300">{r.running}</span> running / capacity {r.capacity}</div>
              <div>Last seen {timeAgo(r.lastSeen)}</div>
            </div>
            <div className="flex flex-wrap gap-1">
              {r.labels.length === 0 && <span className="text-[10px] text-slate-600">no labels</span>}
              {r.labels.map(l => (
                <span key={l} className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800/60 text-slate-300">{l}</span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
