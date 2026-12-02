'use client'

import { useState } from 'react'
import useSWR, { mutate as mutateGlobal } from 'swr'
import { fetchJson } from '@/lib/fetch-json'
import type { UpdaterStatus } from '@/lib/updater-types'

export default function UpdaterPanel({ isAdmin, isSuperAdmin }: { isAdmin: boolean; isSuperAdmin: boolean }) {
  const { data, error, mutate } = useSWR<UpdaterStatus>(isAdmin ? '/api/updater' : null, fetchJson, { refreshInterval: 5000 })
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [verifiedId, setVerifiedId] = useState('')
  const buttonClass = 'rounded-lg border border-slate-700 px-3 py-2 text-xs text-white disabled:opacity-40 disabled:cursor-not-allowed'

  async function act(action: 'check' | 'verify' | 'approve') {
    setBusy(true)
    setActionError('')
    try {
      const updated = await fetchJson<UpdaterStatus>('/api/updater', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id: data?.verification?.id, confirmation }),
      })
      await mutate(updated, { revalidate: false })
      setVerifiedId(action === 'verify' ? updated.verification?.id ?? '' : '')
      setConfirmation('')
      await mutateGlobal('/api/audit')
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Updater operation failed.')
      setVerifiedId('')
    } finally { setBusy(false) }
  }

  if (!isAdmin) return <p className="text-sm text-slate-400">An administrator is required to view release verification and installation.</p>
  const active = data?.job && ['queued', 'running', 'manual-recovery'].includes(data.job.status)
  const verification = data?.verification
  const canApprove = isSuperAdmin && data?.enabled && !error && !busy && !active && data.worker === 'online'
    && verification && verification.id === verifiedId && Date.now() - verification.at < 15 * 60 * 1000
    && confirmation === verification.confirmation

  return <section className="space-y-5 rounded-xl border border-slate-800 bg-[#0d1117] p-5 text-sm text-slate-300">
    <h3 className="font-semibold text-white">About &amp; client-approved updates</h3>
    <p>Installed: {data?.installed ? `${data.installed.version} · ${data.installed.commit.slice(0, 12)} · ${data.installed.publishedAt}` : 'Unknown'}</p>
    <p>Installation: {error || !data ? 'Unknown' : data.enabled ? 'Operator-enabled; approval required for each release' : 'Disabled by default'} · Worker: {error ? 'Unknown' : data?.worker ?? 'Unknown'}</p>
    <p className="text-xs text-slate-500">Verification never modifies application files. Client data, secrets, dependencies and configuration are not updated. Installation stops the app while building.</p>
    {data?.baselineError && <p role="alert" className="text-amber-400">{data.baselineError}</p>}
    {(error || actionError) && <p role="alert" className="text-red-400">{actionError || 'Updater status failed; displayed information may be stale.'}</p>}
    <div className="flex flex-wrap gap-2">
      <button className={buttonClass} disabled={busy || !!active || !!error} onClick={() => act('check')}>Check latest release</button>
      <button className={buttonClass} disabled={!isSuperAdmin || busy || !!active || !!error} onClick={() => act('verify')}>Read-only verification</button>
    </div>
    {!isSuperAdmin && <p className="text-xs text-slate-400">Only the designated super-admin can verify and approve updates. An operator must designate one on existing installations.</p>}
    {data?.check && <div className="space-y-2">
      <p>Last check: {data.check.checkedAt} · {data.check.status}</p>
      {data.check.error && <p role="alert" className="text-red-400">{data.check.error}</p>}
      {data.check.latest && <p>Latest: {data.check.latest.version} · {data.check.latest.commit.slice(0, 12)} · {data.check.latest.publishedAt}</p>}
      {data.check.status === 'known' && !data.check.eligible && <p className="text-amber-400">Not installable: already installed, blocked or no application changes.</p>}
      {data.check.diff && (['added', 'changed', 'deleted', 'conflicts', 'blocked'] as const).map(kind =>
        <details key={kind}><summary className="cursor-pointer capitalize">{kind} ({data.check?.diff?.[kind].length})</summary>
          <ul className="max-h-48 overflow-auto pl-4 font-mono text-xs">{data.check?.diff?.[kind].map(name => <li key={name}>{name}</li>)}</ul>
        </details>)}
    </div>}
    {verification && isSuperAdmin && <div className="space-y-2">
      <p>Explicit approval for {verification.version}. Type <code>{verification.confirmation}</code> after reviewing the verified file lists.</p>
      {verification.id !== verifiedId && <p className="text-amber-400">Run read-only verification in this session before approving.</p>}
      <input aria-label="Release installation approval" value={confirmation} onChange={event => setConfirmation(event.target.value)}
        autoComplete="off" className="w-full rounded border border-slate-700 bg-slate-900 p-2" />
      <button className={buttonClass} disabled={!canApprove} onClick={() => act('approve')}>Approve this installation</button>
      {!data?.enabled && <p className="text-amber-400">Installation remains disabled. Operator setup and client approval are required outside the UI.</p>}
    </div>}
    {data?.job && <div role="status">
      <p>Installation {data.job.version}: {data.job.status} · {data.job.stage}</p>
      {data.job.status === 'running' && data.worker !== 'online' && <p className="text-amber-400">Worker liveness is unknown during long commands. If interrupted, operator recovery is required; do not retry.</p>}
      {data.job.error && <p className="text-red-400">{data.job.error}</p>}
      {data.job.status === 'manual-recovery' && <p className="text-amber-400">Do not retry. An operator must inspect the durable journal and backups.</p>}
    </div>}
    <p className="text-xs text-slate-500">Check, verification and installation events are recorded in Settings &gt; Audit Log.</p>
  </section>
}
