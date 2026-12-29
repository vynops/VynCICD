'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { Plus, Trash2, X, Loader2, UsersRound } from 'lucide-react'
import type { User } from '@/lib/user-store'
import type { Team } from '@/lib/team-store'
import { fetchJson, fetchList } from '@/lib/fetch-json'

function memberLabel(member: string, users: User[]): string {
  const user = users.find(u => u.id === member || u.email.toLowerCase() === member.toLowerCase())
  return user ? user.name : member
}

function TeamModal({ team, users, onClose, onSave }: { team?: Team; users: User[]; onClose: () => void; onSave: () => void }) {
  const [name, setName] = useState(team?.name ?? '')
  const [description, setDescription] = useState(team?.description ?? '')
  const [idpGroup, setIdpGroup] = useState(team?.idpGroup ?? '')
  const [members, setMembers] = useState<string[]>(team?.members ?? [])
  const [extraEmails, setExtraEmails] = useState(
    (team?.members ?? []).filter(m => !users.some(u => u.id === m)).join('\n'),
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const userIds = members.filter(m => users.some(u => u.id === m))

  function toggle(id: string) {
    setMembers(current => current.includes(id) ? current.filter(m => m !== id) : [...current, id])
  }

  async function submit() {
    if (!name.trim()) { setError('Team name is required.'); return }
    setSaving(true)
    setError('')
    const emails = extraEmails.split(/[\s,]+/).map(e => e.trim()).filter(Boolean)
    try {
      await fetchJson(team ? `/api/teams/${encodeURIComponent(team.id)}` : '/api/teams', {
        method: team ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description, idpGroup, members: [...userIds, ...emails] }),
      })
      onSave()
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to save team.')
    } finally {
      setSaving(false)
    }
  }

  const inputClass = 'w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/50'
  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={() => !saving && onClose()}>
      <div className="bg-[#111827] border border-slate-700 rounded-2xl p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-sm font-bold text-white">{team ? 'Edit Team' : 'Add Team'}</h2>
          <button onClick={onClose} disabled={saving} aria-label="Close team form"><X size={15} className="text-slate-500 hover:text-white" /></button>
        </div>
        {error && <div role="alert" className="mb-4 p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400">{error}</div>}
        <div className="space-y-4">
          <label className="block text-xs text-slate-400">Name
            <input value={name} onChange={e => setName(e.target.value)} placeholder="payments" className={`${inputClass} mt-1`} />
          </label>
          <label className="block text-xs text-slate-400">Description
            <input value={description} onChange={e => setDescription(e.target.value)} className={`${inputClass} mt-1`} />
          </label>
          <label className="block text-xs text-slate-400">IdP group (optional)
            <input value={idpGroup} onChange={e => setIdpGroup(e.target.value)} placeholder="vyncicd-payments" className={`${inputClass} mt-1`} />
            <span className="block text-[10px] text-slate-600 mt-1">Users whose SSO groups claim contains this group join the team at sign-in, and leave it when removed from the group.</span>
          </label>
          <fieldset>
            <legend className="text-xs text-slate-400 mb-1">Members</legend>
            <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-800 divide-y divide-slate-800/60">
              {users.map(u => (
                <label key={u.id} className="flex items-center gap-2 px-3 py-1.5 text-xs text-slate-300 cursor-pointer hover:bg-slate-800/40">
                  <input type="checkbox" checked={members.includes(u.id)} onChange={() => toggle(u.id)} />
                  <span className="text-white">{u.name}</span>
                  <span className="text-slate-500 font-mono">{u.email}</span>
                  <span className="ml-auto text-[10px] text-slate-500 capitalize">{u.role}</span>
                </label>
              ))}
              {users.length === 0 && <p className="px-3 py-2 text-xs text-slate-500">No users.</p>}
            </div>
          </fieldset>
          <label className="block text-xs text-slate-400">Members by email (people who have not signed in yet)
            <textarea value={extraEmails} onChange={e => setExtraEmails(e.target.value)} rows={2} placeholder="dev@example.com" className={`${inputClass} mt-1 font-mono`} />
          </label>
        </div>
        <div className="flex justify-end gap-2 mt-6">
          <button onClick={onClose} disabled={saving} className="px-3 py-2 rounded-lg text-xs text-slate-400 hover:text-white">Cancel</button>
          <button onClick={submit} disabled={saving} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-bold disabled:opacity-50">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Save
          </button>
        </div>
      </div>
    </div>
  )
}

export default function TeamsPanel({ users, isAdmin }: { users: User[]; isAdmin: boolean }) {
  const { data, error, isLoading, mutate } = useSWR<Team[]>('/api/teams', fetchList)
  const teams = Array.isArray(data) ? data : []
  const [editing, setEditing] = useState<Team | null>(null)
  const [creating, setCreating] = useState(false)
  const [actionError, setActionError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  async function remove(team: Team) {
    if (!confirm(`Delete team "${team.name}"?`)) return
    setBusyId(team.id)
    setActionError('')
    try {
      await fetchJson(`/api/teams/${encodeURIComponent(team.id)}`, { method: 'DELETE' })
      await mutate()
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Unable to delete team.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="bg-[#0d1117] border border-slate-800/60 rounded-xl p-4 space-y-3">
      {(creating || editing) && (
        <TeamModal team={editing ?? undefined} users={users} onClose={() => { setCreating(false); setEditing(null) }} onSave={() => { void mutate() }} />
      )}
      <div className="flex items-center gap-2">
        <UsersRound className="w-4 h-4 text-emerald-400" />
        <span className="text-xs font-semibold text-white">Teams</span>
        <span className="text-[11px] text-slate-500 hidden sm:inline">Own pipelines, deploy to environments and approve gated stages.</span>
        {isAdmin && (
          <button onClick={() => setCreating(true)} className="ml-auto flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-white text-[11px] font-bold">
            <Plus className="w-3 h-3" /> Add Team
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-xs text-red-400">Unable to load teams.</p>}
      {actionError && <p role="alert" className="text-xs text-red-400">{actionError}</p>}
      {isLoading && <p className="text-xs text-slate-500">Loading teams...</p>}
      {!isLoading && !error && teams.length === 0 && <p className="text-xs text-slate-500">No teams yet. Pipelines and environments without teams keep the plain role rules.</p>}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {teams.map(team => {
          const members = Array.from(new Set([...team.members, ...(team.syncedMembers ?? [])]))
          return (
            <div key={team.id} className="bg-slate-900/40 rounded-lg p-3 space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-white">{team.name}</span>
                {team.idpGroup && <span className="text-[9px] font-mono bg-slate-800 text-slate-400 px-1.5 py-0.5 rounded">IdP: {team.idpGroup}</span>}
                {isAdmin && (
                  <div className="ml-auto flex items-center gap-2">
                    <button onClick={() => setEditing(team)} disabled={busyId !== null} className="text-[10px] text-slate-500 hover:text-white border border-slate-700 px-2 py-0.5 rounded-lg disabled:opacity-30">Edit</button>
                    <button onClick={() => remove(team)} disabled={busyId !== null} aria-label={`Delete team ${team.name}`} className="text-red-400 hover:text-red-300 disabled:opacity-30"><Trash2 className="w-3.5 h-3.5" /></button>
                  </div>
                )}
              </div>
              {team.description && <p className="text-[11px] text-slate-500">{team.description}</p>}
              <p className="text-[11px] text-slate-400">
                {members.length ? members.map(m => memberLabel(m, users)).join(', ') : 'No members'}
              </p>
            </div>
          )
        })}
      </div>
    </div>
  )
}
