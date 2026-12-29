'use client'

import type { NotificationChannel, Pipeline } from '@/lib/data-store'
import TeamPicker from '@/components/team/TeamPicker'

type EventTrigger = 'push' | 'pull_request' | 'tag'

export interface PipelineEventsForm {
  triggerOn: Pipeline['triggerOn']
  branches: string
  branchesIgnore: string
  paths: string
  pathsIgnore: string
  tags: string
  pullRequestTargets: string
  ownerTeams: string[]
  notify: boolean
  onSuccess: boolean
  onFailure: boolean
  onFixed: boolean
  onApprovalRequired: boolean
  channels: NotificationChannel[]
  emails: string
}

const lines = (list?: string[]) => (list ?? []).join('\n')
const toList = (text: string) => text.split(/\r?\n|,/).map(s => s.trim()).filter(Boolean)

export function eventsFormFromPipeline(p?: Pipeline): PipelineEventsForm {
  const n = p?.notifications
  return {
    triggerOn: p?.triggerOn ?? ['push'],
    branches: lines(p?.branches),
    branchesIgnore: lines(p?.branchesIgnore),
    paths: lines(p?.paths),
    pathsIgnore: lines(p?.pathsIgnore),
    tags: lines(p?.tags),
    pullRequestTargets: lines(p?.pullRequestTargets),
    ownerTeams: p?.ownerTeams ?? [],
    notify: Boolean(n),
    onSuccess: n?.onSuccess ?? false,
    onFailure: n?.onFailure ?? true,
    onFixed: n?.onFixed ?? true,
    onApprovalRequired: n?.onApprovalRequired ?? true,
    channels: n?.channels ?? ['email'],
    emails: (n?.emails ?? []).join(', '),
  }
}

/** Request body fragment for POST/PATCH /api/pipelines. Owner teams are only sent by admins (others cannot change them). */
export function eventsFormToBody(form: PipelineEventsForm, isAdmin: boolean): Record<string, unknown> {
  return {
    triggerOn: form.triggerOn,
    branches: toList(form.branches),
    branchesIgnore: toList(form.branchesIgnore),
    paths: toList(form.paths),
    pathsIgnore: toList(form.pathsIgnore),
    tags: toList(form.tags),
    pullRequestTargets: toList(form.pullRequestTargets),
    ...(isAdmin ? { ownerTeams: form.ownerTeams } : {}),
    notifications: form.notify ? {
      onSuccess: form.onSuccess,
      onFailure: form.onFailure,
      onFixed: form.onFixed,
      onApprovalRequired: form.onApprovalRequired,
      channels: form.channels,
      emails: toList(form.emails),
    } : null,
  }
}

const areaCls = 'w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono placeholder-slate-600 focus:outline-none focus:border-emerald-500/50'

function ListField({ label, hint, value, onChange, placeholder }: { label: string; hint?: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <label className="block">
      <span className="block text-[11px] text-slate-400 mb-1">{label}{hint && <span className="text-slate-600"> — {hint}</span>}</span>
      <textarea value={value} onChange={e => onChange(e.target.value)} rows={2} placeholder={placeholder} className={areaCls} />
    </label>
  )
}

function Check({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="w-3.5 h-3.5 rounded border-slate-700 bg-slate-900" />
      {label}
    </label>
  )
}

const EVENT_TRIGGERS: { id: EventTrigger; label: string }[] = [
  { id: 'push', label: 'Push' },
  { id: 'pull_request', label: 'Pull / merge request' },
  { id: 'tag', label: 'Tag push' },
]

export default function PipelineEventsFields({ value, onChange, isAdmin }: {
  value: PipelineEventsForm; onChange: (next: PipelineEventsForm) => void; isAdmin: boolean
}) {
  const set = <K extends keyof PipelineEventsForm>(key: K, v: PipelineEventsForm[K]) => onChange({ ...value, [key]: v })
  const toggleTrigger = (id: EventTrigger, on: boolean) =>
    set('triggerOn', on ? Array.from(new Set([...value.triggerOn, id])) : value.triggerOn.filter(t => t !== id))
  const toggleChannel = (id: NotificationChannel, on: boolean) =>
    set('channels', on ? Array.from(new Set([...value.channels, id])) : value.channels.filter(c => c !== id))
  const has = (id: EventTrigger) => value.triggerOn.includes(id)

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-slate-800 p-3 space-y-3">
        <p className="text-[11px] font-semibold text-slate-300">Triggers</p>
        <div className="flex flex-wrap gap-4">
          {EVENT_TRIGGERS.map(t => <Check key={t.id} checked={has(t.id)} onChange={on => toggleTrigger(t.id, on)} label={t.label} />)}
        </div>
        <p className="text-[10px] text-slate-600">
          Globs: <code>*</code> within a path segment, <code>**</code> across segments, <code>{'{a,b}'}</code> alternatives, leading <code>!</code> negates. One pattern per line.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <ListField label="Branches" hint="empty uses the branch field" value={value.branches} onChange={v => set('branches', v)} placeholder={'main\nrelease/**'} />
          <ListField label="Ignore branches" value={value.branchesIgnore} onChange={v => set('branchesIgnore', v)} placeholder="dependabot/**" />
          <ListField label="Paths" hint="run only when a changed file matches" value={value.paths} onChange={v => set('paths', v)} placeholder={'src/**\npackage.json'} />
          <ListField label="Ignore paths" value={value.pathsIgnore} onChange={v => set('pathsIgnore', v)} placeholder={'docs/**\n**/*.md'} />
          {has('tag') && <ListField label="Tags" hint="empty matches every tag" value={value.tags} onChange={v => set('tags', v)} placeholder="v*" />}
          {has('pull_request') && <ListField label="PR target branches" hint="empty matches every target" value={value.pullRequestTargets} onChange={v => set('pullRequestTargets', v)} placeholder="main" />}
        </div>
        {has('pull_request') && (
          <p className="text-[10px] text-amber-400/80">Pull requests from forks run without vault secrets and skip deploy stages.</p>
        )}
        <p className="text-[10px] text-slate-600">Path filters apply to pushes; when the provider sends no file list (Bitbucket) or a truncated one, the pipeline runs.</p>
      </div>

      <div className="rounded-lg border border-slate-800 p-3 space-y-2">
        <p className="text-[11px] font-semibold text-slate-300">Owner teams</p>
        <p className="text-[10px] text-slate-600">When set, only admins and developers in these teams can edit or run this pipeline. Viewers stay read-only.</p>
        <TeamPicker value={value.ownerTeams} onChange={ids => set('ownerTeams', ids)} disabled={!isAdmin} />
        {!isAdmin && <p className="text-[10px] text-slate-600">Only admins can change owner teams.</p>}
      </div>

      <div className="rounded-lg border border-slate-800 p-3 space-y-3">
        <Check checked={value.notify} onChange={v => set('notify', v)} label="Pipeline notifications (replace the global build alerts for this pipeline)" />
        {value.notify && (
          <>
            <div className="flex flex-wrap gap-4">
              <Check checked={value.onFailure} onChange={v => set('onFailure', v)} label="Failure" />
              <Check checked={value.onFixed} onChange={v => set('onFixed', v)} label="Fixed" />
              <Check checked={value.onApprovalRequired} onChange={v => set('onApprovalRequired', v)} label="Approval required" />
              <Check checked={value.onSuccess} onChange={v => set('onSuccess', v)} label="Every success" />
            </div>
            <div className="flex flex-wrap gap-4">
              <span className="text-[11px] text-slate-500">Channels:</span>
              <Check checked={value.channels.includes('slack')} onChange={v => toggleChannel('slack', v)} label="Slack" />
              <Check checked={value.channels.includes('teams')} onChange={v => toggleChannel('teams', v)} label="Microsoft Teams" />
              <Check checked={value.channels.includes('email')} onChange={v => toggleChannel('email', v)} label="Email" />
            </div>
            {value.channels.includes('email') && (
              <label className="block">
                <span className="block text-[11px] text-slate-400 mb-1">Email recipients <span className="text-slate-600">— empty uses the global alert recipients; approval requests also go to the environment approvers</span></span>
                <input value={value.emails} onChange={e => set('emails', e.target.value)} placeholder="team@example.com" className={areaCls} />
              </label>
            )}
            <p className="text-[10px] text-slate-600">Channels use the webhooks and SMTP server configured in Settings → Notifications.</p>
          </>
        )}
      </div>
    </div>
  )
}
