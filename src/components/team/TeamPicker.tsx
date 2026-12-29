'use client'

import useSWR from 'swr'
import { cn } from '@/lib/utils'
import { fetchList } from '@/lib/fetch-json'

interface TeamOption { id: string; name: string }

/** Multi-select of teams rendered as toggle chips. Unknown ids (deleted teams) stay visible so they can be removed. */
export default function TeamPicker({ value, onChange, disabled, emptyText }: {
  value: string[]; onChange: (ids: string[]) => void; disabled?: boolean; emptyText?: string
}) {
  const { data: teams = [], isLoading } = useSWR<TeamOption[]>('/api/teams', fetchList)
  const options: TeamOption[] = [...teams, ...value.filter(id => !teams.some(t => t.id === id)).map(id => ({ id, name: `${id} (deleted)` }))]
  if (isLoading) return <p className="text-[10px] text-slate-600">Loading teams…</p>
  if (!options.length) return <p className="text-[10px] text-slate-600">{emptyText ?? 'No teams defined yet. Create teams on the Team page.'}</p>
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map(team => {
        const selected = value.includes(team.id)
        return (
          <button key={team.id} type="button" disabled={disabled} aria-pressed={selected}
            onClick={() => onChange(selected ? value.filter(id => id !== team.id) : [...value, team.id])}
            className={cn('text-[11px] px-2 py-1 rounded-lg border transition-colors disabled:opacity-50',
              selected ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-white')}>
            {team.name}
          </button>
        )
      })}
    </div>
  )
}
