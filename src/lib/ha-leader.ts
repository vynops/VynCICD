import os from 'os'
import { haState, setHaState, type HaLeaderInfo } from '@/lib/ha-state'

// Active/passive HA: the instance holding a PostgreSQL session advisory lock is the leader; others stay standby
// (no hydration, no background workers, every request answered 503). The doc-store is a single-writer cache,
// so there is never more than one serving instance. Losing the lock connection fences the leader: it stops
// writing immediately and exits so the supervisor (PM2, Kubernetes) restarts it as a standby.

/** Advisory lock key ("VYNC"); fits in 32 bits so pg_locks shows classid=0, objid=key, objsubid=1. */
export const HA_LOCK_KEY = 1450798659

export interface LockClient {
  connect(): Promise<unknown>
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
  on(event: 'error' | 'end', listener: (error?: Error) => void): unknown
  end(): Promise<void>
}

export interface ElectorOptions {
  instanceId: string
  createClient: (applicationName: string) => LockClient
  /** Hydrate storage and start background work. Runs once, after the lock is held and before serving. */
  onLeader: () => Promise<void>
  /** Stop writing to the database (doc-store fence). */
  onFence: () => void
  /** Install a check that runs inside every write transaction; throws when the lock is no longer held. */
  installWriteFence?: (check: (client: { query: LockClient['query'] }) => Promise<void>) => void
  exit: (code: number) => void
  retryMs?: number
  heartbeatMs?: number
  heartbeatTimeoutMs?: number
  log?: (message: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export function haEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.VYNCICD_HA === '1' && !!env.VYNCICD_DATABASE_URL?.trim()
}

export function defaultInstanceId(env: Record<string, string | undefined> = process.env): string {
  const raw = env.VYNCICD_INSTANCE_ID?.trim() || `${os.hostname()}-${process.pid}`
  return raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48)
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    promise.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })
}

export class LeaderElector {
  private client: LockClient | null = null
  private backendPid: number | null = null
  private timer: unknown = null
  private stopped = false
  private readonly o: Required<Pick<ElectorOptions, 'retryMs' | 'heartbeatMs' | 'heartbeatTimeoutMs' | 'log' | 'setTimer' | 'clearTimer'>> & ElectorOptions

  constructor(options: ElectorOptions) {
    this.o = {
      retryMs: 5000, heartbeatMs: 5000, heartbeatTimeoutMs: 10_000,
      log: message => console.log(message),
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      ...options,
    }
    setHaState({ role: 'standby', instanceId: options.instanceId, leader: null })
  }

  get role() { return haState().role }

  /** Begin campaigning. Resolves after the first attempt; retries continue in the background. */
  async start(): Promise<void> {
    await this.attempt()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) this.o.clearTimer(this.timer)
    this.timer = null
  }

  private schedule(fn: () => Promise<void>, ms: number) {
    if (this.stopped) return
    this.timer = this.o.setTimer(() => { this.timer = null; void fn() }, ms)
  }

  private async ensureClient(): Promise<LockClient> {
    if (this.client) return this.client
    const client = this.o.createClient(`vyncicd-ha:${this.o.instanceId}`)
    client.on('error', error => this.connectionLost(client, error?.message ?? 'connection error'))
    client.on('end', () => this.connectionLost(client, 'connection closed'))
    await client.connect()
    this.client = client
    return client
  }

  private connectionLost(client: LockClient, reason: string) {
    if (client !== this.client) return
    this.client = null
    if (haState().role === 'leader') this.fence(`lock connection lost (${reason})`)
  }

  /** One election round: try the lock; on success become leader, otherwise refresh leader info and retry later. */
  async attempt(): Promise<void> {
    if (this.stopped || haState().role !== 'standby') return
    let client: LockClient
    try {
      client = await this.ensureClient()
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked, pg_backend_pid() AS pid', [HA_LOCK_KEY])
      if (rows[0]?.locked === true) {
        this.backendPid = Number(rows[0].pid)
        await this.promote()
        return
      }
      setHaState({ leader: await this.leaderInfo(client), lastError: undefined })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setHaState({ lastError: message })
      this.o.log(`[ha] standby: election attempt failed: ${message}`)
      const broken = this.client
      this.client = null
      await broken?.end().catch(() => undefined)
    }
    this.schedule(() => this.attempt(), this.o.retryMs)
  }

  private async leaderInfo(client: LockClient): Promise<HaLeaderInfo | null> {
    const { rows } = await client.query(
      `SELECT a.application_name, host(a.client_addr) AS address, a.backend_start
         FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.classid = 0 AND l.objid = $1 AND l.objsubid = 1 AND l.granted
        LIMIT 1`, [HA_LOCK_KEY])
    const row = rows[0]
    if (!row) return null
    const name = String(row.application_name ?? '')
    return {
      instance: name.startsWith('vyncicd-ha:') ? name.slice('vyncicd-ha:'.length) : name || undefined,
      address: row.address == null ? null : String(row.address),
      since: row.backend_start ? new Date(row.backend_start as string).toISOString() : null,
    }
  }

  private async promote() {
    this.o.log(`[ha] ${this.o.instanceId} acquired the leader lock; hydrating before serving.`)
    const pid = this.backendPid
    this.o.installWriteFence?.(async tx => {
      const { rows } = await tx.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1 AND pid = $2 AND granted`,
        [HA_LOCK_KEY, pid])
      if (!rows.length) {
        this.fence('leader lock is no longer held by this instance')
        throw new Error('HA fence: this instance is no longer the leader')
      }
    })
    try {
      await this.o.onLeader()
    } catch (error) {
      this.fence(`startup as leader failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (haState().role !== 'standby') return
    setHaState({ role: 'leader', leader: { instance: this.o.instanceId, since: new Date().toISOString() }, lastError: undefined })
    this.o.log(`[ha] ${this.o.instanceId} is the leader.`)
    this.schedule(() => this.heartbeat(), this.o.heartbeatMs)
  }

  /** Leader keep-alive: the lock connection must answer and still hold the lock, or this instance fences itself. */
  async heartbeat(): Promise<void> {
    if (this.stopped || haState().role !== 'leader') return
    const client = this.client
    if (!client) { this.fence('lock connection missing'); return }
    try {
      const { rows } = await withTimeout(client.query(
        `SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1 AND pid = pg_backend_pid() AND granted`,
        [HA_LOCK_KEY]), this.o.heartbeatTimeoutMs, 'leader heartbeat')
      if (Number(rows[0]?.held) < 1) { this.fence('advisory lock no longer held'); return }
    } catch (error) {
      this.fence(error instanceof Error ? error.message : String(error))
      return
    }
    this.schedule(() => this.heartbeat(), this.o.heartbeatMs)
  }

  /** Stop serving and writing immediately, then exit so the supervisor restarts this process as a standby. */
  fence(reason: string): void {
    if (haState().role === 'fenced') return
    setHaState({ role: 'fenced', lastError: reason })
    this.stop()
    console.error(`[ha] FENCED ${this.o.instanceId}: ${reason}. Exiting so a supervisor restarts this instance as a standby.`)
    try { this.o.onFence() } finally {
      const client = this.client
      this.client = null
      void client?.end().catch(() => undefined)
      this.o.exit(1)
    }
  }
}

/** Production wiring: a dedicated pg.Client holds the lock; leadership hydrates the doc-store and starts workers. */
export async function startLeaderElection(onLeader: () => Promise<void>): Promise<LeaderElector> {
  const url = process.env.VYNCICD_DATABASE_URL!.trim()
  const { default: pg } = await import('pg')
  const { fenceDocStore, setDocStoreFence } = await import('@/lib/doc-store')
  const elector = new LeaderElector({
    instanceId: defaultInstanceId(),
    createClient: applicationName => new pg.Client({
      connectionString: url, application_name: applicationName, keepAlive: true, keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    }) as unknown as LockClient,
    onLeader,
    onFence: fenceDocStore,
    installWriteFence: check => setDocStoreFence(check),
    exit: code => process.exit(code),
    retryMs: Number(process.env.VYNCICD_HA_RETRY_MS) || 5000,
    heartbeatMs: Number(process.env.VYNCICD_HA_HEARTBEAT_MS) || 5000,
  })
  console.log(`[ha] ${defaultInstanceId()} starting as standby; campaigning for leadership.`)
  await elector.start()
  return elector
}
