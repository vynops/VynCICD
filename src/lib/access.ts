// Permission decisions for teams. Pure and client-safe: callers supply teams and users.
import type { Environment, Pipeline } from '@/lib/data-store'

export type Role = 'admin' | 'editor' | 'viewer'
export interface Actor { id: string; email: string; role: Role }

/** A team with its members expanded to both user ids and lower-case emails. */
export interface TeamRef { id: string; name: string; members: string[] }

interface TeamLike { id: string; name: string; members: string[]; syncedMembers?: string[] }
interface UserLike { id: string; email: string }

export function resolveTeamRefs(teams: TeamLike[], users: UserLike[]): TeamRef[] {
  const byId = new Map(users.map(u => [u.id, u]))
  const byEmail = new Map(users.map(u => [u.email.toLowerCase(), u]))
  return teams.map(team => {
    const members = new Set<string>()
    for (const raw of [...team.members, ...(team.syncedMembers ?? [])]) {
      const user = byId.get(raw) ?? byEmail.get(raw.toLowerCase())
      if (user) { members.add(user.id); members.add(user.email.toLowerCase()) }
      else if (raw.includes('@')) members.add(raw.toLowerCase())
    }
    return { id: team.id, name: team.name, members: Array.from(members) }
  })
}

export function isTeamMember(actor: Pick<Actor, 'id' | 'email'>, teamIds: string[] | undefined, teams: TeamRef[]): boolean {
  if (!teamIds?.length) return false
  const email = actor.email.trim().toLowerCase()
  return teams.some(t => teamIds.includes(t.id) && (t.members.includes(actor.id) || t.members.includes(email)))
}

export function teamEmails(teamIds: string[] | undefined, teams: TeamRef[]): string[] {
  if (!teamIds?.length) return []
  return teams.filter(t => teamIds.includes(t.id)).flatMap(t => t.members.filter(m => m.includes('@')))
}

function teamNames(teamIds: string[], teams: TeamRef[]): string {
  return teamIds.map(id => teams.find(t => t.id === id)?.name ?? id).join(', ')
}

/** Why the actor may not edit, trigger or cancel runs of this pipeline, or null when allowed. */
export function pipelineEditProblem(actor: Actor, pipeline: Pick<Pipeline, 'name' | 'ownerTeams'>, teams: TeamRef[]): string | null {
  if (actor.role === 'admin') return null
  if (actor.role !== 'editor') return 'Viewers have read-only access.'
  if (!pipeline.ownerTeams?.length) return null
  if (isTeamMember(actor, pipeline.ownerTeams, teams)) return null
  return `Pipeline "${pipeline.name}" is owned by ${teamNames(pipeline.ownerTeams, teams)}; only admins or members of those teams can change or run it.`
}

/** Why the actor may not manually deploy this pipeline's stages into restricted environments, or null. */
export function deployAccessProblem(
  actor: Actor, pipeline: Pick<Pipeline, 'stages'>, envs: Environment[], teams: TeamRef[],
): string | null {
  if (actor.role === 'admin') return null
  const targets = new Set(pipeline.stages.filter(s => s.type === 'deploy' && s.environment).map(s => s.environment as string))
  for (const env of envs) {
    if (!targets.has(env.name) || !env.deployTeams?.length) continue
    if (!isTeamMember(actor, env.deployTeams, teams)) {
      return `Only admins or members of ${teamNames(env.deployTeams, teams)} can deploy to "${env.name}".`
    }
  }
  return null
}

/** True when any setting refers to teams, so callers can skip loading the team store otherwise. */
export function usesTeams(pipeline?: Pick<Pipeline, 'ownerTeams'> | null, envs: Environment[] = []): boolean {
  return Boolean(pipeline?.ownerTeams?.length) || envs.some(e => e.approverTeams?.length || e.deployTeams?.length)
}

/** Optional deployTeams/approverTeams from an environment request; only fields present in the body are returned. */
export function parseEnvironmentTeams(
  body: unknown, knownIds: () => Set<string>,
): { value: Partial<Pick<Environment, 'deployTeams' | 'approverTeams'>> } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { value: {} }
  const b = body as Record<string, unknown>
  const value: Partial<Pick<Environment, 'deployTeams' | 'approverTeams'>> = {}
  for (const field of ['deployTeams', 'approverTeams'] as const) {
    if (!(field in b)) continue
    const parsed = parseTeamIds(b[field], field, knownIds())
    if ('error' in parsed) return parsed
    value[field] = parsed.value
  }
  return { value }
}

/** Normalises a list of team ids from request input; returns an error for unknown ids. */
export function parseTeamIds(value: unknown, field: string, knownIds: Set<string>): { value: string[] | undefined } | { error: string } {
  if (value === undefined || value === null) return { value: undefined }
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) return { error: `${field} must be a list of team ids.` }
  const ids = Array.from(new Set((value as string[]).map(v => v.trim()).filter(Boolean)))
  const unknown = ids.find(id => !knownIds.has(id))
  if (unknown) return { error: `${field}: unknown team "${unknown.slice(0, 60)}".` }
  return { value: ids.length ? ids : undefined }
}
