'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { fetchJson } from '@/lib/fetch-json'
import type { AuditEvent } from '@/lib/updater-types'

export default function HistoryLogPanel({ isAdmin }: { isAdmin: boolean }) {
  const [query, setQuery] = useState('')
  const { data, error } = useSWR<{ events: AuditEvent[]; updaterAuditError: string | null }>(
    isAdmin ? `/api/audit?limit=500&q=${encodeURIComponent(query)}` : null, fetchJson, { refreshInterval: 10000 },
  )

  if (!isAdmin) return <p className="text-sm text-slate-400">An administrator is required to view the audit log.</p>

  return <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0d1117] p-5 text-sm text-slate-300">
    <h3 className="font-semibold text-white">Audit Log</h3>
    <p className="text-xs text-slate-500">Latest 500 matching events, newest first. Search covers actor, action, result, IP address and details. Credentials and secret values are not recorded.</p>
    <input aria-label="Search audit log" value={query} maxLength={200} onChange={event => setQuery(event.target.value)}
      placeholder="Search events" className="w-full rounded border border-slate-700 bg-slate-900 p-2 text-sm" />
    {(error || data?.updaterAuditError) && <p role="alert" className="text-red-400">{data?.updaterAuditError || 'Audit log could not be loaded.'}</p>}
    {!data && !error && <p role="status" className="text-slate-400">Loading audit log...</p>}
    {data && !data.events.length && <p>{query ? 'No matching events.' : 'No recorded events.'}</p>}
    {!!data?.events.length && (
      <div tabIndex={0} aria-label="Audit log entries" className="max-h-[28rem] overflow-y-auto rounded-lg border border-slate-800">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-slate-900 text-slate-400">
            <tr>
              <th scope="col" className="p-2">Time</th>
              <th scope="col" className="p-2">Actor</th>
              <th scope="col" className="p-2">IP address</th>
              <th scope="col" className="p-2">Action</th>
              <th scope="col" className="p-2">Result</th>
              <th scope="col" className="p-2">Detail</th>
            </tr>
          </thead>
          <tbody>
            {data.events.map(event => (
              <tr key={event.id} className="border-t border-slate-800 align-top">
                <td className="whitespace-nowrap p-2"><time>{event.at}</time></td>
                <td className="break-all p-2" title={event.actor}>{event.actorName || event.actor}</td>
                <td className="whitespace-nowrap p-2">{event.ip || '—'}</td>
                <td className="p-2">{event.action}</td>
                <td className="p-2">{event.result}</td>
                <td className="break-all p-2">{event.detail ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </section>
}
