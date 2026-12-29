// Validation for the optional pipeline trigger, ownership and notification fields (pure; shared by create and update).
import type { NotificationChannel, Pipeline, PipelineNotifications } from '@/lib/data-store'
import { parseTeamIds } from '@/lib/access'
import { parseTriggerLists } from '@/lib/trigger-filters'

export type PipelineExtras = Partial<Pick<Pipeline,
  'branches' | 'branchesIgnore' | 'paths' | 'pathsIgnore' | 'tags' | 'pullRequestTargets' | 'ownerTeams' | 'notifications' | 'triggerOn'>>

const CHANNELS: NotificationChannel[] = ['slack', 'teams', 'email']
const TRIGGERS: Pipeline['triggerOn'] = ['push', 'pull_request', 'tag', 'schedule', 'manual']
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function parseNotifications(value: unknown): { value: PipelineNotifications | undefined } | { error: string } {
  if (value === undefined || value === null) return { value: undefined }
  if (typeof value !== 'object' || Array.isArray(value)) return { error: 'notifications must be an object.' }
  const v = value as Record<string, unknown>
  const out: PipelineNotifications = { channels: [] }
  for (const key of ['onSuccess', 'onFailure', 'onFixed', 'onApprovalRequired'] as const) {
    if (v[key] === undefined) continue
    if (typeof v[key] !== 'boolean') return { error: `notifications.${key} must be true or false.` }
    out[key] = v[key] as boolean
  }
  if (!Array.isArray(v.channels) || v.channels.some(c => !CHANNELS.includes(c as NotificationChannel))) {
    return { error: 'notifications.channels must list slack, teams and/or email.' }
  }
  out.channels = Array.from(new Set(v.channels as NotificationChannel[]))
  if (v.emails !== undefined) {
    const raw = typeof v.emails === 'string' ? v.emails.split(/[,\s]+/) : v.emails
    if (!Array.isArray(raw) || raw.some(e => typeof e !== 'string')) return { error: 'notifications.emails must be a list of email addresses.' }
    const emails = Array.from(new Set((raw as string[]).map(e => e.trim().toLowerCase()).filter(Boolean)))
    const bad = emails.find(e => !EMAIL_RE.test(e) || e.length > 254)
    if (bad) return { error: `notifications.emails: "${bad.slice(0, 80)}" is not an email address.` }
    if (emails.length > 50) return { error: 'notifications.emails accepts at most 50 addresses.' }
    if (emails.length) out.emails = emails
  }
  return { value: out }
}

/**
 * Parses whichever of the optional fields are present in the body. A present-but-empty value
 * comes back as `undefined`, meaning "clear the field".
 */
export function parsePipelineExtras(body: Record<string, unknown>, knownTeamIds: () => Set<string>): { value: PipelineExtras } | { error: string } {
  const triggers = parseTriggerLists(body)
  if ('error' in triggers) return triggers
  const value: PipelineExtras = { ...triggers.value }
  if ('triggerOn' in body && body.triggerOn !== undefined) {
    if (!Array.isArray(body.triggerOn) || body.triggerOn.some(t => !TRIGGERS.includes(t as Pipeline['triggerOn'][number]))) {
      return { error: 'triggerOn must list push, pull_request, tag, schedule and/or manual.' }
    }
    value.triggerOn = Array.from(new Set(body.triggerOn as Pipeline['triggerOn']))
  }
  if ('ownerTeams' in body) {
    const owners = parseTeamIds(body.ownerTeams, 'ownerTeams', knownTeamIds())
    if ('error' in owners) return owners
    value.ownerTeams = owners.value
  }
  if ('notifications' in body) {
    const notifications = parseNotifications(body.notifications)
    if ('error' in notifications) return notifications
    value.notifications = notifications.value
  }
  return { value }
}

/** Applies parsed extras onto a pipeline, deleting cleared fields so stored JSON stays minimal. */
export function applyPipelineExtras<T extends PipelineExtras>(target: T, extras: PipelineExtras): T {
  const out = { ...target } as Record<string, unknown>
  for (const [key, val] of Object.entries(extras)) {
    if (val === undefined) delete out[key]
    else out[key] = val
  }
  return out as T
}

export function sameTeams(a: string[] | undefined, b: string[] | undefined): boolean {
  const x = [...(a ?? [])].sort()
  const y = [...(b ?? [])].sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}
