/**
 * PostgreSQL document storage behind the existing synchronous load/save helpers.
 *
 * When VYNCICD_DATABASE_URL is set, instrumentation hydrates every collection from Postgres into memory
 * before the server accepts requests. Reads come from memory (a fresh copy per read, like a file read) and
 * writes update memory synchronously and are persisted to Postgres right after, in order, as a per-document
 * diff. This keeps one in-process writer (PM2 fork mode, one replica), the same model as the JSON files.
 * Without a database URL (or before hydration — builds, scripts, tests) the stores keep using data/*.json.
 */
import crypto from 'node:crypto'

/** Append-only; must match DDL_STEPS in ops/postgres/pg-tool.mjs (a test keeps them in sync). */
export const DDL_STEPS = [
  {
    version: 1,
    name: 'documents',
    sql: `
      CREATE TABLE IF NOT EXISTS vyncicd_documents (
        collection  text        NOT NULL,
        id          text        NOT NULL,
        position    integer     NOT NULL,
        doc         jsonb       NOT NULL,
        updated_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (collection, id)
      );
      CREATE INDEX IF NOT EXISTS vyncicd_documents_order ON vyncicd_documents (collection, position);
      CREATE INDEX IF NOT EXISTS vyncicd_documents_doc ON vyncicd_documents USING gin (doc jsonb_path_ops);`,
  },
]

export interface QueryClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
  release?(error?: Error | boolean): void
}
/** Hands out a connection for one unit of work (a pool checkout in production). */
export type Connector = () => Promise<QueryClient>

interface Row { id: string; position: number; json: string }
interface Persisted { position: number; hash: string }
interface Collection {
  json: string                       // serialized current value (what reads parse)
  persisted: Map<string, Persisted>  // what Postgres holds, by document id
  dirty: boolean
}
interface StoreState {
  connect: Connector | null
  collections: Map<string, Collection>
  hydrated: boolean
  flushing: Promise<void> | null
  scheduled: boolean
  lastError: string | null
  lastFlushAt: string | null
  retryTimer: ReturnType<typeof setTimeout> | null
  /** HA fencing: runs inside every flush transaction before COMMIT; throws when this instance lost leadership. */
  fence?: ((client: QueryClient) => Promise<void>) | null
  fenced?: boolean
}

function state(): StoreState {
  const g = globalThis as typeof globalThis & { __vyncicdDocStore?: StoreState }
  return (g.__vyncicdDocStore ??= {
    connect: null, collections: new Map(), hydrated: false, flushing: null, scheduled: false,
    lastError: null, lastFlushAt: null, retryTimer: null,
  })
}

/** Collection name for a data file: `runs.json` → `runs`, `audit.jsonl` → `audit`. */
export function collectionName(file: string): string {
  return file.replace(/\.jsonl?$/, '')
}

export function databaseEnabled(): boolean {
  return state().hydrated
}

const hash = (json: string) => crypto.createHash('sha1').update(json).digest('hex')

/** Marker row for an empty array (same as pg-tool), so "emptied" and "never written" stay distinct. */
const EMPTY_ROW_ID = '~empty'

/** Same id rules as ops/postgres/pg-tool.mjs: objects are one row `_`; array items use `id`, else `#position`. */
export function toRows(value: unknown): Row[] {
  if (!Array.isArray(value)) return [{ id: '_', position: 0, json: JSON.stringify(value) }]
  if (!value.length) return [{ id: EMPTY_ROW_ID, position: 0, json: '[]' }]
  const seen = new Set<string>()
  return value.map((doc, position) => {
    const candidate = doc && typeof doc === 'object' && typeof (doc as { id?: unknown }).id === 'string' ? (doc as { id: string }).id : ''
    const id = candidate && !candidate.startsWith('~') && !seen.has(candidate) ? candidate : `#${position}`
    seen.add(id)
    return { id, position, json: JSON.stringify(doc ?? null) }
  })
}

export function fromRows(rows: { id: string; position: number; doc: unknown }[]): unknown {
  if (rows.length === 1 && rows[0].id === '_') return rows[0].doc
  if (rows.length === 1 && rows[0].id === EMPTY_ROW_ID) return []
  return [...rows].sort((a, b) => a.position - b.position).map(r => r.doc)
}

export function dbLoad<T>(file: string): T | undefined {
  const entry = state().collections.get(collectionName(file))
  return entry ? JSON.parse(entry.json) as T : undefined
}

export function dbSave(file: string, value: unknown): void {
  const s = state()
  if (!s.hydrated) throw new Error('Database storage is not ready.')
  const name = collectionName(file)
  const json = JSON.stringify(value)
  const entry = s.collections.get(name)
  if (entry) {
    if (entry.json === json) return
    entry.json = json
    entry.dirty = true
  } else {
    s.collections.set(name, { json, persisted: new Map(), dirty: true })
  }
  scheduleFlush()
}

/** Append one document to an array collection (audit log). */
export function dbAppend(file: string, doc: unknown): void {
  const current = dbLoad<unknown[]>(file)
  dbSave(file, [...(Array.isArray(current) ? current : []), doc])
}

function scheduleFlush() {
  const s = state()
  if (s.scheduled || !s.connect) return
  s.scheduled = true
  setImmediate(() => { s.scheduled = false; void flushDocStore().catch(() => undefined) })
}

async function writeCollection(client: QueryClient, name: string, entry: Collection) {
  const rows = toRows(JSON.parse(entry.json))
  const next = new Map<string, Persisted>()
  const upserts: Row[] = []
  const moves: Row[] = []
  for (const row of rows) {
    const h = hash(row.json)
    next.set(row.id, { position: row.position, hash: h })
    const before = entry.persisted.get(row.id)
    if (!before || before.hash !== h) upserts.push(row)
    else if (before.position !== row.position) moves.push(row)
  }
  const removed = [...entry.persisted.keys()].filter(id => !next.has(id))
  if (removed.length) {
    await client.query('DELETE FROM vyncicd_documents WHERE collection = $1 AND id = ANY($2::text[])', [name, removed])
  }
  if (upserts.length) {
    await client.query(
      `INSERT INTO vyncicd_documents (collection, id, position, doc)
       SELECT $1, t.id, t.position, t.doc FROM unnest($2::text[], $3::int[], $4::jsonb[]) AS t(id, position, doc)
       ON CONFLICT (collection, id) DO UPDATE SET position = EXCLUDED.position, doc = EXCLUDED.doc, updated_at = now()`,
      [name, upserts.map(r => r.id), upserts.map(r => r.position), upserts.map(r => r.json)],
    )
  }
  if (moves.length) {
    await client.query(
      `UPDATE vyncicd_documents d SET position = t.position
       FROM unnest($2::text[], $3::int[]) AS t(id, position)
       WHERE d.collection = $1 AND d.id = t.id`,
      [name, moves.map(r => r.id), moves.map(r => r.position)],
    )
  }
  return next
}

/** Persist every dirty collection in one transaction. Concurrent callers share the in-flight flush. */
export async function flushDocStore(): Promise<void> {
  const s = state()
  if (!s.connect) return
  while (s.flushing) await s.flushing
  const dirty = [...s.collections.entries()].filter(([, e]) => e.dirty)
  if (!dirty.length) return
  const connect = s.connect
  const run = (async () => {
    // Snapshot first: saves that land while this flush awaits mark the collection dirty again.
    const work = dirty.map(([name, entry]) => ({ name, entry, json: entry.json }))
    for (const w of work) w.entry.dirty = false
    let client: QueryClient | null = null
    try {
      client = await connect()
      await client.query('BEGIN')
      const results: { entry: Collection; persisted: Map<string, Persisted> }[] = []
      for (const w of work) {
        const snapshot: Collection = { json: w.json, persisted: w.entry.persisted, dirty: false }
        results.push({ entry: w.entry, persisted: await writeCollection(client, w.name, snapshot) })
      }
      if (s.fence) await s.fence(client)
      await client.query('COMMIT')
      for (const r of results) r.entry.persisted = r.persisted
      s.lastError = null
      s.lastFlushAt = new Date().toISOString()
      client.release?.()
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => undefined)
        client.release?.(true)
      }
      for (const w of work) w.entry.dirty = true
      s.lastError = error instanceof Error ? error.message : String(error)
      if (s.fenced) throw error
      console.error('[storage] Postgres write failed; retrying in 2s:', s.lastError)
      if (!s.retryTimer) s.retryTimer = setTimeout(() => { s.retryTimer = null; scheduleFlush() }, 2000)
      throw error
    }
  })()
  s.flushing = run
  try { await run } finally { s.flushing = null }
  if ([...s.collections.values()].some(e => e.dirty)) scheduleFlush()
}

export async function migrateDocStore(client: QueryClient): Promise<number[]> {
  await client.query('CREATE TABLE IF NOT EXISTS vyncicd_schema_versions (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())')
  const { rows } = await client.query('SELECT version FROM vyncicd_schema_versions')
  const applied = new Set(rows.map(r => Number(r.version)))
  const ran: number[] = []
  for (const step of DDL_STEPS) {
    if (applied.has(step.version)) continue
    await client.query('BEGIN')
    try {
      await client.query(step.sql)
      await client.query('INSERT INTO vyncicd_schema_versions (version, name) VALUES ($1, $2)', [step.version, step.name])
      await client.query('COMMIT')
      ran.push(step.version)
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }
  return ran
}

/** Load every collection into memory and switch the stores to Postgres. */
export async function hydrateDocStore(connect: Connector): Promise<{ collections: number; documents: number }> {
  const client = await connect()
  let rows: Record<string, unknown>[]
  try {
    await migrateDocStore(client)
    rows = (await client.query('SELECT collection, id, position, doc FROM vyncicd_documents ORDER BY collection, position')).rows
    client.release?.()
  } catch (error) {
    client.release?.(true)
    throw error
  }
  const grouped = new Map<string, { id: string; position: number; doc: unknown }[]>()
  for (const r of rows) {
    const doc = typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc
    const list = grouped.get(String(r.collection)) ?? []
    list.push({ id: String(r.id), position: Number(r.position), doc })
    grouped.set(String(r.collection), list)
  }
  const s = state()
  s.collections.clear()
  for (const [name, list] of grouped) {
    const value = fromRows(list)
    const persisted = new Map<string, Persisted>()
    // Hash our own serialization (jsonb reorders keys), so unchanged documents are not rewritten later.
    for (const row of toRows(value)) persisted.set(row.id, { position: row.position, hash: hash(row.json) })
    const fromDb = new Map(list.map(r => [r.id, r.position]))
    for (const [id, p] of persisted) if (fromDb.get(id) !== p.position) p.hash = ''
    s.collections.set(name, { json: JSON.stringify(value), persisted, dirty: false })
  }
  s.connect = connect
  s.hydrated = true
  return { collections: grouped.size, documents: rows.length }
}

export function docStoreStatus() {
  const s = state()
  return {
    backend: s.hydrated ? 'postgres' as const : 'files' as const,
    pendingWrites: [...s.collections.values()].filter(e => e.dirty).length,
    lastError: s.lastError,
    lastFlushAt: s.lastFlushAt,
  }
}

/** Test helper: forget all state (does not touch the database). */
export function resetDocStore(): void {
  const s = state()
  if (s.retryTimer) clearTimeout(s.retryTimer)
  s.connect = null; s.collections.clear(); s.hydrated = false; s.flushing = null; s.scheduled = false
  s.lastError = null; s.lastFlushAt = null; s.retryTimer = null; s.fence = null; s.fenced = false
}

/** HA: check leadership inside every write transaction (see lib/ha-leader). */
export function setDocStoreFence(check: ((client: QueryClient) => Promise<void>) | null): void {
  state().fence = check
}

/** HA: this instance lost leadership — never write to Postgres again (pending changes are dropped). */
export function fenceDocStore(): void {
  const s = state()
  s.fenced = true
  s.connect = null
  if (s.retryTimer) { clearTimeout(s.retryTimer); s.retryTimer = null }
}

/** Connect with VYNCICD_DATABASE_URL and hydrate, retrying for up to ~60s; exits the process if it never succeeds. */
export async function startDocStore(): Promise<void> {
  const url = process.env.VYNCICD_DATABASE_URL?.trim()
  if (!url) return
  const { default: pg } = await import('pg')
  let lastError: unknown
  for (let attempt = 1; attempt <= 12; attempt++) {
    const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000 })
    pool.on('error', error => console.error('[storage] Postgres pool error:', error.message))
    try {
      // Each unit of work checks out one connection so BEGIN/COMMIT share a session.
      const connect: Connector = () => pool.connect()
      const { collections, documents } = await hydrateDocStore(connect)
      if (!collections && process.env.VYNCICD_DATABASE_ALLOW_EMPTY !== '1') {
        console.error('[storage] The database is empty. Import data first (node ops/postgres/pg-tool.mjs import) or set VYNCICD_DATABASE_ALLOW_EMPTY=1 for a fresh install.')
        process.exit(1)
      }
      console.log(`[storage] Using PostgreSQL (${collections} collections, ${documents} documents).`)
      const flushOnExit = () => { void flushDocStore().catch(() => undefined) }
      process.once('beforeExit', flushOnExit)
      return
    } catch (error) {
      lastError = error
      await pool.end().catch(() => undefined)
      console.error(`[storage] Postgres not ready (attempt ${attempt}/12): ${error instanceof Error ? error.message : error}`)
      await new Promise(resolve => setTimeout(resolve, 5000))
    }
  }
  console.error('[storage] Giving up on PostgreSQL; refusing to start on stale file data.', lastError)
  process.exit(1)
}
