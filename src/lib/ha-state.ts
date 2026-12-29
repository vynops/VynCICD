// High-availability role of this instance, shared through globalThis between instrumentation (which runs the
// leader election) and the Node.js-runtime middleware (which refuses traffic while not leader).
// No Node-only imports: the middleware bundle includes this file.

export type HaRole = 'disabled' | 'standby' | 'leader' | 'fenced'

export interface HaLeaderInfo {
  instance?: string
  address?: string | null
  since?: string | null
}

export interface HaState {
  role: HaRole
  instanceId: string
  since: string
  leader: HaLeaderInfo | null
  lastError?: string
}

type HaGlobal = typeof globalThis & { __vyncicdHa?: HaState }

export function haState(): HaState {
  const g = globalThis as HaGlobal
  return g.__vyncicdHa ?? { role: 'disabled', instanceId: '', since: '', leader: null }
}

export function setHaState(patch: Partial<HaState>): HaState {
  const g = globalThis as HaGlobal
  const current = haState()
  const next: HaState = { ...current, ...patch, ...(patch.role && patch.role !== current.role ? { since: new Date().toISOString() } : {}) }
  g.__vyncicdHa = next
  return next
}

/** Public HA summary for /api/health. */
export function haSummary(state: HaState = haState()) {
  return { role: state.role, instanceId: state.instanceId || null, since: state.since || null, leader: state.leader }
}

/**
 * 503 response body when this instance must not serve (standby or fenced), else null. Applies to every route,
 * including /api/health, so load balancers only route to the leader.
 */
export function haUnavailable(state: HaState = haState()): Record<string, unknown> | null {
  if (state.role !== 'standby' && state.role !== 'fenced') return null
  return {
    status: state.role,
    error: state.role === 'standby'
      ? 'This VynCICD instance is a standby; requests are served by the leader.'
      : 'This VynCICD instance lost leadership and is shutting down.',
    ...haSummary(state),
  }
}
