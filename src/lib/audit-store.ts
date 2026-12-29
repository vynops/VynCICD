import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import lockfile from 'proper-lockfile'
import type { AuditEvent } from './updater-types'
import { databaseEnabled, dbAppend, dbLoad } from '@/lib/doc-store'

function logPath() { return path.join(process.cwd(), 'data', 'audit.jsonl') }

// The reverse proxy overwrites X-Real-IP; the rightmost X-Forwarded-For entry is the one it appended.
export function clientIp(req?: Request): string {
  if (!req) return ''
  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp.slice(0, 64)
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').map(value => value.trim()).filter(Boolean)
  return forwarded?.length ? forwarded[forwarded.length - 1].slice(0, 64) : ''
}

function searchable(event: AuditEvent): unknown[] {
  return [event.actor, event.actorName, event.action, event.result, event.detail, event.ip]
}

export function matchesAudit(event: AuditEvent, query: string): boolean {
  const search = query.trim().toLowerCase()
  return !search || searchable(event).some(value => typeof value === 'string' && value.toLowerCase().includes(search))
}

export function recordAudit(actor: string, action: string, result: string, detail = '', req?: Request) {
  const event = { id: crypto.randomUUID(), at: new Date().toISOString(), actor, action, result, detail, ip: clientIp(req) }
  if (databaseEnabled()) return dbAppend('audit.jsonl', event)
  const filename = logPath()
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  const release = lockfile.lockSync(filename, { realpath: false })
  try {
    const fd = fs.openSync(filename, 'a', 0o600)
    try {
      fs.writeSync(fd, JSON.stringify(event) + '\n')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
  } finally { release() }
}

export function recordAuditBestEffort(actor: string, action: string, result: string, detail = '', req?: Request): void {
  try {
    recordAudit(actor, action, result, detail, req)
  } catch (error) {
    console.error(`[audit] Unable to record ${action} (${result})`, error)
  }
}

export function readAudit(limit = 100, query = '', actorNames?: ReadonlyMap<string, string>): AuditEvent[] {
  const decorate = (events: AuditEvent[]) => events
    .map(event => ({ ...event, actorName: actorNames?.get(event.actor) ?? event.actor }))
    .reverse()
    .filter(event => matchesAudit(event, query))
    .slice(0, limit)
  if (databaseEnabled()) return decorate(dbLoad<AuditEvent[]>('audit.jsonl') ?? [])
  try {
    return decorate(fs.readFileSync(logPath(), 'utf8').trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as AuditEvent))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}
