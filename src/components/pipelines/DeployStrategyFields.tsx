'use client'

import { useState } from 'react'
import type { AnalysisSpec, CanarySpec, CanaryStep, DeployStrategy, PipelineStage } from '@/lib/data-store'
import { ANALYSIS_COMPARISONS } from '@/lib/deploy-strategy'

const INPUT = 'w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-300 placeholder-slate-600 focus:outline-none focus:border-emerald-500'

type Patch = Partial<PipelineStage>

/** Drops undefined values and returns undefined for an empty object. */
function compact<T extends object>(obj: T): T | undefined {
  const out = Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== '')) as T
  return Object.keys(out).length ? out : undefined
}

function intOrUndefined(v: string): number | undefined {
  const n = Number(v)
  return v.trim() && Number.isFinite(n) ? n : undefined
}

/** "20:60s, 50:2m" → [{ weight: 20, pause: '60s' }, { weight: 50, pause: '2m' }] (malformed entries are kept for validation). */
export function parseCanarySteps(text: string): CanaryStep[] | undefined {
  const steps = text.split(/[,\n]/).map(s => s.trim()).filter(Boolean).map(entry => {
    const [w, pause] = entry.split(':').map(v => v.trim())
    const weight = Number(w.replace(/%$/, ''))
    return { weight, ...(pause ? { pause } : {}) } as CanaryStep
  })
  return steps.length ? steps : undefined
}

function formatSteps(steps: CanaryStep[] | undefined): string {
  return (steps ?? []).map(s => `${s.weight}${s.pause !== undefined ? `:${s.pause}` : ''}`).join(', ')
}

export default function DeployStrategyFields({ stage, onChange }: { stage: PipelineStage; onChange: (patch: Patch) => void }) {
  const tool = stage.deployTool ?? 'kubectl'
  const strategy: DeployStrategy = stage.strategy ?? 'rolling'
  const [stepsText, setStepsText] = useState(formatSteps(stage.canary?.steps))
  const [analysisOpen, setAnalysisOpen] = useState(Boolean(stage.analysis))
  const analysis = stage.analysis ?? {}
  const setAnalysis = (patch: Partial<AnalysisSpec>) => onChange({ analysis: compact({ ...analysis, ...patch }) })
  // Steps may be missing while editing; validation on save reports it.
  const setCanary = (patch: Partial<CanarySpec>) => onChange({ canary: compact({ ...stage.canary, ...patch }) as CanarySpec | undefined })
  const http = analysis.http
  const prom = analysis.prometheus

  return (
    <div className="space-y-2 border-t border-slate-800 pt-2">
      <select
        className={INPUT}
        value={strategy}
        onChange={e => {
          const next = e.target.value as DeployStrategy
          setStepsText(next === 'canary' ? '20:60s, 50:2m' : '')
          onChange({
            strategy: next === 'rolling' ? undefined : next,
            blueGreen: next === 'blue-green' ? { scaleDownDelay: '60s' } : undefined,
            canary: next === 'canary' ? { steps: [{ weight: 20, pause: '60s' }, { weight: 50, pause: '2m' }] } : undefined,
          })
        }}
      >
        <option value="rolling">strategy: rolling update (default)</option>
        <option value="blue-green" disabled={tool !== 'kubectl'}>strategy: blue-green{tool !== 'kubectl' ? ' (kubectl manifests only)' : ''}</option>
        <option value="canary" disabled={tool !== 'kubectl'}>strategy: canary{tool !== 'kubectl' ? ' (kubectl manifests only)' : ''}</option>
      </select>

      {strategy === 'blue-green' && (
        <div className="grid grid-cols-3 gap-2">
          <input className={INPUT} placeholder="service (if several)" value={stage.blueGreen?.service ?? ''}
            onChange={e => onChange({ blueGreen: compact({ ...stage.blueGreen, service: e.target.value || undefined }) })} />
          <input className={INPUT} placeholder="deployment (if several)" value={stage.blueGreen?.deployment ?? ''}
            onChange={e => onChange({ blueGreen: compact({ ...stage.blueGreen, deployment: e.target.value || undefined }) })} />
          <input className={INPUT} placeholder="scale-down delay (60s)" value={stage.blueGreen?.scaleDownDelay ?? ''}
            onChange={e => onChange({ blueGreen: compact({ ...stage.blueGreen, scaleDownDelay: e.target.value || undefined }) })} />
        </div>
      )}
      {strategy === 'canary' && (
        <div className="space-y-2">
          <input className={INPUT} placeholder="steps weight:pause, e.g. 20:60s, 50:2m" value={stepsText}
            onChange={e => { setStepsText(e.target.value); setCanary({ steps: parseCanarySteps(e.target.value) }) }} />
          <div className="grid grid-cols-3 gap-2">
            <input className={INPUT} placeholder="deployment (if several)" value={stage.canary?.deployment ?? ''}
              onChange={e => setCanary({ deployment: e.target.value || undefined })} />
            <input className={INPUT} placeholder="service (for ingress mode)" value={stage.canary?.service ?? ''}
              onChange={e => setCanary({ service: e.target.value || undefined })} />
            <input className={INPUT} placeholder="NGINX ingress (optional)" value={stage.canary?.ingress ?? ''}
              onChange={e => setCanary({ ingress: e.target.value || undefined })} />
          </div>
          <p className="text-[10px] text-slate-500">
            Without an ingress, traffic is split by the replica ratio of the stable and canary Deployments behind the same Service, so precision depends on the replica count.
            With an NGINX ingress, the <code>canary-weight</code> annotation sets the exact percentage.
          </p>
        </div>
      )}

      <label className="flex items-center gap-2 text-[11px] text-slate-400">
        <input type="checkbox" checked={analysisOpen} onChange={e => { setAnalysisOpen(e.target.checked); if (!e.target.checked) onChange({ analysis: undefined }) }} />
        Automated analysis{strategy === 'rolling' ? ' with automatic rollback' : ''} (pod readiness and restarts are always checked{strategy === 'rolling' ? ' when enabled' : ''})
      </label>
      {analysisOpen && (
        <div className="space-y-2 pl-2 border-l border-slate-800">
          <div className="grid grid-cols-2 gap-2">
            <input className={INPUT} placeholder="max restarts (1)" value={analysis.maxRestarts ?? ''}
              onChange={e => setAnalysis({ maxRestarts: intOrUndefined(e.target.value) })} />
            <input className={INPUT} placeholder="readiness timeout (5m)" value={analysis.readinessTimeout ?? ''}
              onChange={e => setAnalysis({ readinessTimeout: e.target.value || undefined })} />
          </div>
          <input className={INPUT} placeholder="HTTP check URL (optional), e.g. https://{{env}}.example.com/healthz" value={http?.url ?? ''}
            onChange={e => setAnalysis({ http: e.target.value ? { ...http, url: e.target.value } : undefined })} />
          {http?.url && (
            <div className="grid grid-cols-3 gap-2">
              <input className={INPUT} placeholder="expected status (200)" value={http.expectedStatus ?? ''}
                onChange={e => setAnalysis({ http: compact({ ...http, expectedStatus: intOrUndefined(e.target.value) }) })} />
              <input className={INPUT} placeholder="probes (10)" value={http.probes ?? ''}
                onChange={e => setAnalysis({ http: compact({ ...http, probes: intOrUndefined(e.target.value) }) })} />
              <input className={INPUT} placeholder="min success % (95)" value={http.minSuccessRate ?? ''}
                onChange={e => setAnalysis({ http: compact({ ...http, minSuccessRate: intOrUndefined(e.target.value) }) })} />
            </div>
          )}
          <input className={INPUT} placeholder="Prometheus URL (optional), e.g. http://prometheus.monitoring:9090" value={prom?.url ?? ''}
            onChange={e => setAnalysis({ prometheus: e.target.value ? { comparison: '<', threshold: 0, query: '', ...prom, url: e.target.value } : undefined })} />
          {prom?.url && (
            <div className="space-y-2">
              <textarea className={`${INPUT} font-mono resize-none`} rows={2}
                placeholder='PromQL returning one number, e.g. sum(rate(http_requests_total{code=~"5.."}[2m])) / sum(rate(http_requests_total[2m]))'
                value={prom.query} onChange={e => setAnalysis({ prometheus: { ...prom, query: e.target.value } })} />
              <div className="grid grid-cols-2 gap-2">
                <select className={INPUT} value={prom.comparison} onChange={e => setAnalysis({ prometheus: { ...prom, comparison: e.target.value as typeof prom.comparison } })}>
                  {ANALYSIS_COMPARISONS.map(c => <option key={c} value={c}>value must be {c}</option>)}
                </select>
                <input className={INPUT} placeholder="threshold" value={String(prom.threshold)}
                  onChange={e => setAnalysis({ prometheus: { ...prom, threshold: Number(e.target.value) } })} />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
