'use client'

import useSWR from 'swr'
import { Download, FileArchive, FlaskConical } from 'lucide-react'
import type { PipelineRun, StageRun } from '@/lib/data-store'
import { isDagStages, stageDepths } from '@/lib/stage-graph'
import { fetchJson } from '@/lib/fetch-json'
import { cn, timeAgo } from '@/lib/utils'

const NODE_COLOR: Record<string, string> = {
  success: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300',
  failed: 'border-red-500/50 bg-red-500/10 text-red-300',
  running: 'border-blue-500/50 bg-blue-500/10 text-blue-300 animate-pulse',
  pending: 'border-slate-700 bg-slate-900/60 text-slate-400',
  awaiting_approval: 'border-amber-500/50 bg-amber-500/10 text-amber-300',
  skipped: 'border-slate-800 bg-slate-900/30 text-slate-600',
  cancelled: 'border-slate-800 bg-slate-900/30 text-slate-500',
}

function nodeStatus(stage: StageRun) {
  return stage.status === 'pending' && stage.approval?.status === 'pending' ? 'awaiting_approval' : stage.status
}

/** Stages grouped into columns by dependency depth (linear runs are one stage per column). */
export function StageGraph({ run }: { run: PipelineRun }) {
  if (run.stages.length < 2) return null
  const depths = stageDepths(run.stages)
  const columns: StageRun[][] = []
  run.stages.forEach((stage, i) => { (columns[depths[i]] ??= []).push(stage) })
  const dag = isDagStages(run.stages)
  return (
    <div className="mb-4">
      <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
        Graph{dag ? '' : ' (sequential)'}
      </div>
      <div className="flex items-stretch gap-2 overflow-x-auto pb-1" role="list" aria-label="Stage graph">
        {columns.map((column, depth) => (
          <div key={depth} className="flex items-center gap-2">
            {depth > 0 && <span className="text-slate-600 text-xs" aria-hidden>→</span>}
            <div className="flex flex-col gap-1.5 min-w-[120px]">
              {column.map(stage => {
                const status = nodeStatus(stage)
                return (
                  <div
                    key={stage.name} role="listitem"
                    title={`${stage.name}: ${status.replace(/_/g, ' ')}${stage.dependsOn?.length ? ` · needs ${stage.dependsOn.join(', ')}` : ''}`}
                    className={cn('px-2 py-1 rounded border text-[11px] font-medium truncate', NODE_COLOR[status] ?? NODE_COLOR.pending)}
                  >
                    {stage.name}
                    {stage.executor === 'kubernetes' && <span className="ml-1 text-[9px] opacity-70">k8s</span>}
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function StageTestReport({ stage }: { stage: StageRun }) {
  const report = stage.testReport
  if (!report) return null
  return (
    <div className="mb-2 text-[11px]">
      <div className="flex items-center gap-2 text-slate-300">
        <FlaskConical className="w-3 h-3 text-violet-400" />
        <span>{report.tests} tests</span>
        <span className="text-emerald-400">{report.passed} passed</span>
        <span className={report.failed ? 'text-red-400' : 'text-slate-500'}>{report.failed} failed</span>
        <span className="text-slate-500">{report.skipped} skipped</span>
      </div>
      {report.failures.length > 0 && (
        <ul className="mt-1 ml-5 list-disc text-red-300/90 space-y-0.5">
          {report.failures.map((f, i) => (
            <li key={i}>
              <span className="font-mono">{f.suite ? `${f.suite} › ` : ''}{f.name}</span>
              {f.message && <span className="text-slate-500"> — {f.message}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

interface ArtifactView { id: string; stage: string; name: string; kind: 'artifact' | 'junit'; size: number; createdAt: string; expiresAt: string }

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function RunArtifacts({ run }: { run: PipelineRun }) {
  const declares = run.stages.some(s => s.artifacts || s.reports || s.sbom || s.provenance)
  const { data } = useSWR<{ artifacts: ArtifactView[] }>(declares ? `/api/runs/${encodeURIComponent(run.id)}/artifacts` : null, fetchJson, { refreshInterval: ['running', 'pending'].includes(run.status) ? 10000 : 0 })
  if (!declares) return null
  const artifacts = data?.artifacts ?? []
  return (
    <div className="mb-4">
      <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Artifacts</div>
      {artifacts.length === 0 && <p className="text-xs text-slate-500">No artifacts uploaded{['running', 'pending'].includes(run.status) ? ' yet' : ''}.</p>}
      <div className="space-y-1">
        {artifacts.map(a => (
          <a
            key={a.id}
            href={`/api/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(a.id)}`}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-900/40 hover:bg-slate-800/50 text-xs text-slate-300"
          >
            <FileArchive className={cn('w-3.5 h-3.5', a.kind === 'junit' ? 'text-violet-400' : 'text-emerald-400')} />
            <span className="font-mono flex-1 truncate">{a.stage} / {a.name}</span>
            <span className="text-slate-500">{formatSize(a.size)}</span>
            <span className="text-slate-600" title={`Expires ${a.expiresAt}`}>{timeAgo(a.createdAt)}</span>
            <Download className="w-3.5 h-3.5 text-slate-500" />
          </a>
        ))}
      </div>
    </div>
  )
}
