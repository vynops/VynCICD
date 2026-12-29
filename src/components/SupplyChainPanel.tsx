'use client'

import useSWR from 'swr'
import { BadgeCheck, FileText, ShieldAlert, ShieldCheck } from 'lucide-react'
import { fetchList } from '@/lib/fetch-json'
import type { PipelineRun } from '@/lib/data-store'
import type { SupplyChainRecord, VulnerabilitySummary } from '@/lib/supply-chain'

type RecordView = SupplyChainRecord & { vulnerabilities?: VulnerabilitySummary }

function Flag({ ok, label, title }: { ok: boolean; label: string; title?: string }) {
  return (
    <span title={title} className={ok
      ? 'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
      : 'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-slate-800 text-slate-500 border border-slate-700'}>
      {ok ? <ShieldCheck className="w-3 h-3" /> : <ShieldAlert className="w-3 h-3" />}{label}
    </span>
  )
}

function Vulns({ v }: { v?: VulnerabilitySummary }) {
  if (!v || !v.scans) return <span className="text-[10px] text-slate-600">no scans</span>
  return (
    <span className="text-[10px] text-slate-400">
      <span className={v.critical ? 'text-red-400' : ''}>C{v.critical}</span> · <span className={v.high ? 'text-orange-400' : ''}>H{v.high}</span> · M{v.medium} · L{v.low}
    </span>
  )
}

function RecordRow({ r, showRun }: { r: RecordView; showRun: boolean }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 space-y-1">
      <div className="font-mono text-[11px] text-slate-200 break-all">{r.image}</div>
      <div className="flex flex-wrap items-center gap-2">
        <Flag ok={r.signed} label={r.signed ? 'signed' : 'unsigned'} title={r.keyId ? `key ${r.keyId}` : undefined} />
        <Flag ok={r.provenance} label="SLSA provenance" />
        <Flag ok={!!r.sbom} label={r.sbom ? `SBOM ${r.sbom.format}` : 'no SBOM'} />
        <Vulns v={r.vulnerabilities} />
        {r.sbom && (
          <a className="inline-flex items-center gap-1 text-[10px] text-emerald-400 hover:text-emerald-300 underline"
            href={`/api/runs/${encodeURIComponent(r.runId)}/artifacts/${encodeURIComponent(r.sbom.artifactId)}`}>
            <FileText className="w-3 h-3" /> {r.sbom.name}
          </a>
        )}
        {r.provenanceArtifactId && (
          <a className="inline-flex items-center gap-1 text-[10px] text-emerald-400 hover:text-emerald-300 underline"
            href={`/api/runs/${encodeURIComponent(r.runId)}/artifacts/${encodeURIComponent(r.provenanceArtifactId)}`}>
            <BadgeCheck className="w-3 h-3" /> provenance
          </a>
        )}
      </div>
      <div className="text-[10px] text-slate-500">
        {showRun && <>{r.pipelineName} · <a className="underline hover:text-slate-300" href={`/runs?run=${encodeURIComponent(r.runId)}`}>run {r.runId.slice(0, 8)}</a> · </>}
        {r.repoFullName}@{r.branch} · <span className="font-mono">{r.commit.slice(0, 12)}</span> · stage {r.stage}
      </div>
    </div>
  )
}

/** Supply-chain records (signature, provenance, SBOM, vulnerabilities) for a run's built images. */
export function RunSupplyChain({ run }: { run: PipelineRun }) {
  const enabled = run.stages.some(s => s.sbom || s.sign || s.provenance)
  const { data = [] } = useSWR<RecordView[]>(enabled ? `/api/supply-chain?runId=${encodeURIComponent(run.id)}` : null, fetchList,
    { refreshInterval: ['running', 'pending'].includes(run.status) ? 10000 : 0 })
  if (!enabled) return null
  return (
    <div className="mb-4">
      <div className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">Supply chain</div>
      {data.length === 0
        ? <p className="text-xs text-slate-500">No image records{['running', 'pending'].includes(run.status) ? ' yet' : ''}.</p>
        : <div className="space-y-2">{data.map(r => <RecordRow key={r.id} r={r} showRun={false} />)}</div>}
    </div>
  )
}

/** Recent supply-chain records across all runs (Security page). */
export function SupplyChainOverview() {
  const { data = [], error } = useSWR<RecordView[]>('/api/supply-chain', fetchList)
  return (
    <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-bold text-white flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-emerald-400" /> Supply chain</h3>
        <span className="text-[10px] text-slate-500">{data.length} image digest record{data.length === 1 ? '' : 's'}</span>
      </div>
      {error && <p className="text-xs text-red-400">{error.message}</p>}
      {!error && data.length === 0 && <p className="text-xs text-slate-500">No images recorded yet — enable sbom / sign / provenance on a build stage.</p>}
      <div className="space-y-2">{data.slice(0, 20).map(r => <RecordRow key={r.id} r={r} showRun />)}</div>
    </div>
  )
}
