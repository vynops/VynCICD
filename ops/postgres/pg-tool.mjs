#!/usr/bin/env node
// PostgreSQL foundation for VynCICD (Phase 2). The app still reads and writes data/*.json;
// these commands prepare a database and prove the data copies across losslessly.
//   VYNCICD_DATABASE_URL=postgres://... node ops/postgres/pg-tool.mjs migrate
//   VYNCICD_DATABASE_URL=postgres://... node ops/postgres/pg-tool.mjs import [--data ./data]
//   VYNCICD_DATABASE_URL=postgres://... node ops/postgres/pg-tool.mjs verify [--data ./data]
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// Append-only: never edit an applied step; add a new version instead.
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

// The encryption key stays on disk (or in VYNCICD_ENCRYPTION_KEY); it is never copied into the database.
const EXCLUDED = new Set(['secrets.key'])

/** Key-sorted JSON so digests match after a jsonb round trip (jsonb reorders keys). */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(v => v === undefined ? 'null' : stableStringify(v)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function rowsFor(docs) {
  const seen = new Set()
  return docs.map((doc, position) => {
    let id = doc && typeof doc === 'object' && typeof doc.id === 'string' && doc.id ? doc.id : `#${position}`
    if (seen.has(id)) id = `#${position}`
    seen.add(id)
    return { id, position, doc }
  })
}

/** Map data/*.json and data/*.jsonl into collections of rows. A JSON object becomes one row with id "_". */
export function readCollections(dataDir) {
  const collections = []
  for (const name of fs.readdirSync(dataDir).sort()) {
    const file = path.join(dataDir, name)
    if (EXCLUDED.has(name) || !fs.statSync(file).isFile()) continue
    const text = fs.readFileSync(file, 'utf8')
    if (name.endsWith('.jsonl')) {
      const docs = text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
      collections.push({ collection: name.slice(0, -6), rows: rowsFor(docs) })
    } else if (name.endsWith('.json')) {
      const parsed = JSON.parse(text)
      collections.push({ collection: name.slice(0, -5), rows: Array.isArray(parsed) ? rowsFor(parsed) : [{ id: '_', position: 0, doc: parsed }] })
    }
  }
  return collections
}

export function digest(rows) {
  const hash = crypto.createHash('sha256')
  for (const row of [...rows].sort((a, b) => a.position - b.position)) hash.update(`${row.id}\n${row.position}\n${stableStringify(row.doc)}\n`)
  return hash.digest('hex')
}

export async function migrate(client) {
  await client.query('CREATE TABLE IF NOT EXISTS vyncicd_schema_versions (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())')
  const { rows } = await client.query('SELECT version FROM vyncicd_schema_versions')
  const applied = new Set(rows.map(r => Number(r.version)))
  const ran = []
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

/** Replace every imported collection in one transaction, so a failed import leaves the database unchanged. */
export async function importData(client, dataDir) {
  const collections = readCollections(dataDir)
  await client.query('BEGIN')
  try {
    for (const { collection, rows } of collections) {
      await client.query('DELETE FROM vyncicd_documents WHERE collection = $1', [collection])
      if (!rows.length) continue
      await client.query(
        `INSERT INTO vyncicd_documents (collection, id, position, doc)
         SELECT $1, t.id, t.position, t.doc FROM unnest($2::text[], $3::int[], $4::jsonb[]) AS t(id, position, doc)`,
        [collection, rows.map(r => r.id), rows.map(r => r.position), rows.map(r => JSON.stringify(r.doc))],
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
  return collections.map(c => ({ collection: c.collection, rows: c.rows.length }))
}

export async function verifyData(client, dataDir) {
  const results = []
  for (const { collection, rows } of readCollections(dataDir)) {
    const db = await client.query('SELECT id, position, doc FROM vyncicd_documents WHERE collection = $1 ORDER BY position', [collection])
    const dbRows = db.rows.map(r => ({ id: r.id, position: Number(r.position), doc: typeof r.doc === 'string' ? JSON.parse(r.doc) : r.doc }))
    results.push({ collection, files: rows.length, database: dbRows.length, match: rows.length === dbRows.length && digest(rows) === digest(dbRows) })
  }
  return results
}

async function connect() {
  const url = process.env.VYNCICD_DATABASE_URL
  if (!url) throw new Error('Set VYNCICD_DATABASE_URL (postgres://user:pass@host:5432/db).')
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const dataIdx = rest.indexOf('--data')
  const dataDir = path.resolve(dataIdx >= 0 ? rest[dataIdx + 1] : 'data')
  if (!['migrate', 'import', 'verify'].includes(command)) {
    console.error('Usage: pg-tool.mjs migrate|import|verify [--data DIR]   (requires VYNCICD_DATABASE_URL)')
    process.exitCode = 2
    return
  }
  const client = await connect()
  try {
    if (command === 'migrate') {
      const ran = await migrate(client)
      console.log(ran.length ? `Applied schema versions: ${ran.join(', ')}` : 'Schema is up to date.')
    } else if (command === 'import') {
      await migrate(client)
      for (const r of await importData(client, dataDir)) console.log(`imported ${r.collection}: ${r.rows}`)
    } else {
      const results = await verifyData(client, dataDir)
      for (const r of results) console.log(`${r.match ? 'OK  ' : 'DIFF'} ${r.collection}: files=${r.files} database=${r.database}`)
      if (results.some(r => !r.match)) process.exitCode = 1
    }
  } finally {
    await client.end()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[postgres] ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  })
}
