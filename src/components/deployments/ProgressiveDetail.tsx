import type { Deployment, ProgressiveRecord } from '@/lib/data-store'
import { cn } from '@/lib/utils'

const OUTCOME_LABEL: Record<ProgressiveRecord['outcome'], { text: string; cls: string }> = {
  promoted: { text: 'promoted', cls: 'text-emerald-400' },
  rolled_back: { text: 'auto rolled back', cls: 'text-orange-400' },
  rollback_failed: { text: 'rollback failed', cls: 'text-red-400' },
  failed: { text: 'failed', cls: 'text-red-400' },
}

/** One-line summary for the deployments table, e.g. "canary 2/3 auto rolled back". */
export function strategySummary(dep: Deployment): string | null {
  const p = dep.progressive
  const strategy = dep.strategy ?? p?.strategy
  if (!strategy && !p) return null
  const parts: string[] = [strategy ?? 'rolling']
  if (p?.strategy === 'canary' && p.totalSteps) parts.push(`${(p.steps ?? []).filter(s => s.status === 'passed').length}/${p.totalSteps}`)
  if (p?.strategy === 'blue-green' && p.color) parts.push(p.color)
  if (p && p.outcome !== 'promoted') parts.push(OUTCOME_LABEL[p.outcome].text)
  else if (p && p.strategy === 'rolling') parts.push('analysed')
  return parts.join(' ')
}

export default function ProgressiveDetail({ progressive }: { progressive: ProgressiveRecord }) {
  const outcome = OUTCOME_LABEL[progressive.outcome]
  return (
    <div className="col-span-full space-y-2">
      <div className="text-[10px] text-slate-500">
        Strategy <span className="font-mono text-white">{progressive.strategy}</span>
        {progressive.color && <> · serving <span className="font-mono text-white">{progressive.color}</span>{progressive.previousColor ? ` (previous ${progressive.previousColor})` : ''}</>}
        {' · '}outcome <span className={cn('font-semibold', outcome.cls)}>{outcome.text}</span>
        {progressive.reason && <span className="text-slate-400"> — {progressive.reason}</span>}
      </div>
      {progressive.strategy === 'canary' && (progressive.totalSteps ?? 0) > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {Array.from({ length: progressive.totalSteps ?? 0 }, (_, i) => {
            const step = progressive.steps?.find(s => s.index === i + 1)
            return (
              <span key={i} className={cn('px-2 py-0.5 rounded font-mono text-[10px] border',
                !step ? 'border-slate-700 text-slate-500' : step.status === 'passed' ? 'border-emerald-700 text-emerald-400' : 'border-red-700 text-red-400')}
                title={step?.canaryReplicas !== undefined ? `${step.canaryReplicas} canary / ${step.stableReplicas} stable replicas` : undefined}>
                step {i + 1}: {step ? `${step.weight}%${step.effectiveWeight !== undefined && step.effectiveWeight !== step.weight ? ` (~${step.effectiveWeight}%)` : ''} ${step.status}` : 'not reached'}
              </span>
            )
          })}
        </div>
      )}
      {progressive.analysis.length > 0 && (
        <div>
          <div className="text-[10px] text-slate-500 mb-0.5">Analysis</div>
          <ul className="space-y-0.5">
            {progressive.analysis.map((a, i) => (
              <li key={i} className="font-mono text-[10px] text-slate-300 break-all">
                <span className={a.ok ? 'text-emerald-400' : 'text-red-400'}>{a.ok ? 'PASS' : 'FAIL'}</span> {a.phase} · {a.check}: {a.detail}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
