'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { fetchJson } from '@/lib/fetch-json'
import type { InstalledBuild, ReleaseStatus } from '@/lib/release-check'

type ReleaseInfo = { installed: InstalledBuild; update: ReleaseStatus; checkedAt: string }

function formatDate(value: string | null | undefined) {
  return value ? new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : ''
}

export default function ReleaseInfoPanel({ isAdmin }: { isAdmin: boolean }) {
  const { data, error, mutate, isLoading } = useSWR<ReleaseInfo>('/api/release', fetchJson, { revalidateOnFocus: false })
  const [refreshing, setRefreshing] = useState(false)

  async function refresh() {
    setRefreshing(true)
    try { await mutate(await fetchJson<ReleaseInfo>('/api/release?refresh=1'), { revalidate: false }) } catch {} finally { setRefreshing(false) }
  }

  const installed = data?.installed
  const update = data?.update
  const release = update && 'release' in update ? update.release : undefined
  const installedLabel = installed?.commit
    ? `${installed.describe ?? installed.commit.slice(0, 12)}${installed.dirty ? ' (local changes)' : ''}${installed.date ? ` · committed ${formatDate(installed.date)}` : ''}`
    : 'Unknown'

  return <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0d1117] p-5 text-sm text-slate-300">
    <div className="flex items-center justify-between gap-3">
      <h3 className="font-semibold text-white">Version</h3>
      {isAdmin && <button className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-white disabled:opacity-40" disabled={refreshing || isLoading} onClick={refresh}>
        {refreshing ? 'Checking…' : 'Check GitHub now'}
      </button>}
    </div>
    <p>Installed: {isLoading ? 'Loading…' : installedLabel}</p>
    <p>Latest release: {release
      ? <>{release.url ? <a className="text-blue-400 hover:underline" href={release.url} target="_blank" rel="noreferrer">{release.tag}</a> : release.tag}{release.publishedAt ? ` · ${formatDate(release.publishedAt)}` : ''}</>
      : isLoading ? 'Loading…' : 'Unknown'}</p>
    {update?.status === 'current' && <p role="status" className="text-emerald-400">Up to date with the latest release.</p>}
    {update?.status === 'newer' && <p role="status" className="text-emerald-400">Installed build is {update.commitsAhead} commit(s) newer than the latest release.</p>}
    {update?.status === 'available' && <div role="status" className="space-y-1">
      <p className="text-amber-400">Update available: {update.release.tag} ({update.commitsBehind} commit(s) ahead of this installation). Ask your administrator to upgrade.</p>
      {update.files.length > 0 && <details><summary className="cursor-pointer">Changed files ({update.files.length}{update.files.length >= 100 ? '+' : ''})</summary>
        <ul className="max-h-48 overflow-auto pl-4 font-mono text-xs">{update.files.map(name => <li key={name}>{name}</li>)}</ul>
      </details>}
    </div>}
    {(update?.status === 'unknown' || update?.status === 'failed') && <p role="alert" className="text-amber-400">{update.message}</p>}
    {error && <p role="alert" className="text-red-400">Release information could not be loaded.</p>}
    {data?.checkedAt && <p className="text-xs text-slate-500">Checked against github.com/vynops/VynCICD at {new Date(data.checkedAt).toLocaleString()}.</p>}
  </section>
}
