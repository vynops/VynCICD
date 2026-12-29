import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { listUsers } from '@/lib/user-store'
import { resolveTeamRefs, type TeamRef } from '@/lib/access'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'

export interface Team {
  id: string
  name: string
  description: string
  members: string[]          // user ids or emails (lower-case)
  idpGroup?: string          // OIDC group whose members are synced into this team on sign-in
  syncedMembers?: string[]   // user ids added by the IdP group sync
  createdAt: string
  updatedAt: string
}

const DATA_DIR = path.join(process.cwd(), 'data')
const TEAMS_FILE = path.join(DATA_DIR, 'teams.json')

export function loadTeams(): Team[] {
  if (databaseEnabled()) return dbLoad<Team[]>('teams.json') ?? []
  if (!fs.existsSync(TEAMS_FILE)) return []
  try { return JSON.parse(fs.readFileSync(TEAMS_FILE, 'utf8')) as Team[] } catch (error) {
    console.error('[teams] Unable to read team storage')
    throw error
  }
}

export function saveTeams(teams: Team[]): void {
  if (databaseEnabled()) { dbSave('teams.json', teams); return }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(TEAMS_FILE, JSON.stringify(teams, null, 2), 'utf8')
}

/** Teams with members expanded to ids and emails, for permission checks. */
export function loadTeamRefs(): TeamRef[] {
  const teams = loadTeams()
  return teams.length ? resolveTeamRefs(teams, listUsers()) : []
}

/** Team refs for approval decisions; skips the store entirely when no environment uses approver teams. */
export function approverTeamRefs(envs: Array<{ approverTeams?: string[] }>): TeamRef[] {
  return envs.some(e => e.approverTeams?.length) ? loadTeamRefs() : []
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type TeamInput = Pick<Team, 'name' | 'description' | 'members' | 'idpGroup'>

export function validateTeamInput(
  body: unknown, teams: Team[], userIds: Set<string>, selfId?: string,
): { value: TeamInput } | { error: string; status: number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Invalid team details.', status: 400 }
  const b = body as Record<string, unknown>
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!NAME_RE.test(name)) return { error: 'Team name must be 1-63 letters, digits, spaces, ".", "_" or "-".', status: 400 }
  if (teams.some(t => t.id !== selfId && t.name.toLowerCase() === name.toLowerCase())) {
    return { error: `Team "${name}" already exists.`, status: 409 }
  }
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 500) : ''
  if (b.members !== undefined && !Array.isArray(b.members)) return { error: 'members must be a list.', status: 400 }
  const members: string[] = []
  for (const raw of (b.members as unknown[] | undefined) ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const member = raw.trim()
    if (userIds.has(member)) members.push(member)
    else if (EMAIL_RE.test(member) && member.length <= 254) members.push(member.toLowerCase())
    else return { error: `Member "${member.slice(0, 80)}" is neither a user nor an email address.`, status: 400 }
  }
  if (members.length > 500) return { error: 'A team can have at most 500 members.', status: 400 }
  const idpGroup = typeof b.idpGroup === 'string' && b.idpGroup.trim() ? b.idpGroup.trim().slice(0, 200) : undefined
  return { value: { name, description, members: Array.from(new Set(members)), idpGroup } }
}

export function createTeam(input: TeamInput): Team {
  const teams = loadTeams()
  const now = new Date().toISOString()
  const team: Team = { id: `t-${crypto.randomUUID().slice(0, 8)}`, ...input, syncedMembers: [], createdAt: now, updatedAt: now }
  if (!team.idpGroup) delete team.idpGroup
  teams.push(team)
  saveTeams(teams)
  return team
}

export function updateTeam(id: string, input: TeamInput): Team | null {
  const teams = loadTeams()
  const idx = teams.findIndex(t => t.id === id)
  if (idx === -1) return null
  const next: Team = { ...teams[idx], ...input, updatedAt: new Date().toISOString() }
  if (!next.idpGroup) { delete next.idpGroup; next.syncedMembers = [] }
  teams[idx] = next
  saveTeams(teams)
  return next
}

export function deleteTeam(id: string): boolean {
  const teams = loadTeams()
  if (!teams.some(t => t.id === id)) return false
  saveTeams(teams.filter(t => t.id !== id))
  return true
}

/** Adds the user to teams whose IdP group they belong to and removes them from synced teams they left. */
export function syncIdpTeams(userId: string, groups: string[]): string[] {
  const teams = loadTeams()
  if (!teams.some(t => t.idpGroup)) return []
  const wanted = new Set(groups.map(g => g.toLowerCase()))
  const joined: string[] = []
  let changed = false
  for (const team of teams) {
    if (!team.idpGroup) continue
    const synced = new Set(team.syncedMembers ?? [])
    const inGroup = wanted.has(team.idpGroup.toLowerCase())
    if (inGroup) joined.push(team.id)
    if (inGroup && !synced.has(userId)) { synced.add(userId); changed = true }
    if (!inGroup && synced.has(userId)) { synced.delete(userId); changed = true }
    team.syncedMembers = Array.from(synced)
  }
  if (changed) saveTeams(teams)
  return joined
}
