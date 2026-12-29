'use client'

import useSWR from 'swr'
import { useState } from 'react'
import { KeyRound, Trash2 } from 'lucide-react'
import { fetchJson, fetchList } from '@/lib/fetch-json'
import { timeAgo } from '@/lib/utils'

interface SecretSummary { id: string; name: string; updatedAt: string; updatedBy: string }

/** Write-only secret editor: names and metadata are listed, values can be replaced but never read back. */
export default function SecretsPanel({ scope, scopeId, hint }: { scope: 'pipeline' | 'environment'; scopeId: string; hint?: string }) {
  const key = `/api/vault?scope=${scope}&scopeId=${encodeURIComponent(scopeId)}`
  const { data: secrets, error: loadError, mutate } = useSWR<SecretSummary[]>(key, fetchList)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const save = async () => {
    setBusy(true)
    setError('')
    try {
      await fetchJson('/api/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, scopeId, name: name.trim(), value }),
      })
      setName('')
      setValue('')
      await mutate()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Secret could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (secret: SecretSummary) => {
    if (!window.confirm(`Delete secret ${secret.name}?`)) return
    setError('')
    try {
      await fetchJson(`/api/vault/${encodeURIComponent(secret.id)}`, { method: 'DELETE' })
      await mutate()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Secret could not be deleted.')
    }
  }

  return (
    <div className="space-y-2 text-[11px]">
      <div className="flex items-center gap-1.5 text-slate-400 font-semibold"><KeyRound className="w-3 h-3" /> Secrets</div>
      {hint && <p className="text-slate-600">{hint}</p>}
      {loadError && <p role="alert" className="text-red-400">{loadError.message}</p>}
      {secrets?.length === 0 && <p className="text-slate-600">No secrets.</p>}
      {secrets?.map(secret => (
        <div key={secret.id} className="flex items-center gap-2">
          <span className="font-mono text-white">{secret.name}</span>
          <span className="text-slate-600 flex-1 truncate">updated {timeAgo(secret.updatedAt)} by {secret.updatedBy}</span>
          <button onClick={() => remove(secret)} aria-label={`Delete ${secret.name}`} className="text-slate-600 hover:text-red-400"><Trash2 className="w-3 h-3" /></button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5">
        <input value={name} onChange={e => setName(e.target.value.toUpperCase())} placeholder="NAME" aria-label="Secret name"
          className="w-28 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white font-mono placeholder-slate-600" />
        <input value={value} onChange={e => setValue(e.target.value)} type="password" autoComplete="new-password" placeholder="value (write-only)" aria-label="Secret value"
          className="flex-1 min-w-24 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white placeholder-slate-600" />
        <button disabled={busy || !name.trim() || !value} onClick={save}
          className="px-2 py-1 rounded bg-emerald-600/80 hover:bg-emerald-500 text-white font-semibold disabled:opacity-40">Save</button>
      </div>
      {error && <p role="alert" className="text-red-400">{error}</p>}
    </div>
  )
}
