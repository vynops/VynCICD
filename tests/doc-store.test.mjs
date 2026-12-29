import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { DDL_STEPS as TOOL_DDL, digest, exportData, importData, readCollections } from '../ops/postgres/pg-tool.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))

function load(relativePath, mocks = {}) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`, mocks)
    return originalRequire(name)
  }
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

// In-memory stand-in for vyncicd_documents that understands the statements doc-store and pg-tool issue.
function fakeDb() {
  let table = new Map()
  let snapshot = null
  const versions = new Set()
  const log = []
  let failNext = false
  const key = (c, id) => `${c}\u0000${id}`
  // jsonb reorders keys; mimic it so code cannot rely on key order surviving a round trip.
  const reorder = v => Array.isArray(v) ? v.map(reorder)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().reverse().map(k => [k, reorder(v[k])])) : v
  const client = {
    released: 0,
    release() { client.released++ },
    async query(sql, params = []) {
      const s = sql.trim()
      log.push(s.split(/\s+/).slice(0, 3).join(' '))
      if (s.startsWith('BEGIN')) { snapshot = new Map(table); return { rows: [] } }
      if (s === 'COMMIT') { snapshot = null; return { rows: [] } }
      if (s === 'ROLLBACK') { if (snapshot) table = snapshot; snapshot = null; return { rows: [] } }
      if (s.startsWith('CREATE TABLE IF NOT EXISTS vyncicd_schema_versions')) return { rows: [] }
      if (s.startsWith('SELECT version')) return { rows: [...versions].map(version => ({ version })) }
      if (s.startsWith('INSERT INTO vyncicd_schema_versions')) { versions.add(params[0]); return { rows: [] } }
      if (s.startsWith('CREATE TABLE IF NOT EXISTS vyncicd_documents')) return { rows: [] }
      if (s.startsWith('SELECT collection, id, position, doc')) {
        return { rows: [...table.values()].sort((a, b) => a.collection.localeCompare(b.collection) || a.position - b.position) }
      }
      if (s.startsWith('DELETE FROM vyncicd_documents WHERE collection = $1 AND id = ANY')) {
        for (const id of params[1]) table.delete(key(params[0], id))
        return { rows: [] }
      }
      if (s.startsWith('DELETE FROM vyncicd_documents')) {
        for (const k of [...table.keys()]) if (k.startsWith(`${params[0]}\u0000`)) table.delete(k)
        return { rows: [] }
      }
      if (s.startsWith('INSERT INTO vyncicd_documents')) {
        if (failNext) { failNext = false; throw new Error('connection lost') }
        const [collection, ids, positions, docs] = params
        ids.forEach((id, i) => table.set(key(collection, id), { collection, id, position: positions[i], doc: reorder(JSON.parse(docs[i])) }))
        return { rows: [] }
      }
      if (s.startsWith('UPDATE vyncicd_documents')) {
        const [collection, ids, positions] = params
        ids.forEach((id, i) => { const row = table.get(key(collection, id)); if (row) row.position = positions[i] })
        return { rows: [] }
      }
      throw new Error(`fake db: unexpected SQL ${s.slice(0, 60)}`)
    },
  }
  return {
    client,
    connect: async () => client,
    rows: collection => [...table.values()].filter(r => r.collection === collection).sort((a, b) => a.position - b.position),
    log,
    clearLog: () => { log.length = 0 },
    failNextInsert: () => { failNext = true },
  }
}

function freshStore() {
  const store = load('src/lib/doc-store.ts')
  store.resetDocStore()
  return store
}

test('doc-store and pg-tool share the same schema steps', () => {
  const store = freshStore()
  assert.deepEqual(store.DDL_STEPS.map(s => [s.version, s.name, s.sql.replace(/\s+/g, ' ').trim()]),
    TOOL_DDL.map(s => [s.version, s.name, s.sql.replace(/\s+/g, ' ').trim()]))
})

test('stores read and write through Postgres once hydrated, writing only changed documents', async () => {
  const db = fakeDb()
  const store = freshStore()
  const dataStore = load('src/lib/data-store.ts', { '@/lib/doc-store': store })
  await db.client.query('BEGIN')
  await importDocs(db, { runs: [{ id: 'r2', status: 'success', stages: [] }, { id: 'r1', status: 'failed', stages: [] }], settings: { theme: 'dark' } })
  await db.client.query('COMMIT')

  const hydrated = await store.hydrateDocStore(db.connect)
  assert.deepEqual(hydrated, { collections: 2, documents: 3 })
  assert.equal(store.databaseEnabled(), true)
  assert.deepEqual(dataStore.loadRuns().map(r => r.id), ['r2', 'r1'])

  // Reads are copies: mutating without saving must not leak into storage.
  dataStore.loadRuns()[0].status = 'cancelled'
  assert.equal(dataStore.loadRuns()[0].status, 'success')

  db.clearLog()
  const run = dataStore.addRun({ status: 'running', stages: [], pipelineId: 'p', startedAt: new Date().toISOString() })
  await store.flushDocStore()
  assert.deepEqual(db.rows('runs').map(r => r.id), [run.id, 'r2', 'r1'])
  const inserts = db.log.filter(l => l.startsWith('INSERT INTO vyncicd_documents'))
  assert.equal(inserts.length, 1, 'only the new run is inserted; the others just move position')
  assert.ok(db.log.some(l => l.startsWith('UPDATE vyncicd_documents')))

  dataStore.updateRun('r1', { status: 'success' })
  dataStore.saveRuns(dataStore.loadRuns().filter(r => r.id !== 'r2'))
  await store.flushDocStore()
  assert.deepEqual(db.rows('runs').map(r => [r.id, r.position, r.doc.status]), [[run.id, 0, 'running'], ['r1', 1, 'success']])
  assert.equal(fs.existsSync(path.join(process.cwd(), 'data', 'runs.json')) && JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'runs.json'), 'utf8')).some(r => r.id === run.id), false,
    'Postgres mode never writes data/*.json')
  store.resetDocStore()
})

test('a failed write rolls back, keeps the change pending, and is retried', async () => {
  const db = fakeDb()
  const store = freshStore()
  await store.hydrateDocStore(db.connect)
  store.dbSave('pipelines.json', [{ id: 'p1', name: 'one' }])
  db.failNextInsert()
  await assert.rejects(store.flushDocStore(), /connection lost/)
  assert.equal(db.rows('pipelines').length, 0)
  assert.equal(store.docStoreStatus().pendingWrites, 1)
  assert.match(store.docStoreStatus().lastError, /connection lost/)
  assert.deepEqual(store.dbLoad('pipelines.json'), [{ id: 'p1', name: 'one' }], 'reads keep serving the latest value')
  await store.flushDocStore()
  assert.deepEqual(db.rows('pipelines').map(r => r.doc.name), ['one'])
  assert.equal(store.docStoreStatus().pendingWrites, 0)
  assert.equal(store.docStoreStatus().lastError, null)
  store.resetDocStore()
})

test('an emptied collection survives a restart as empty, not as never written', async () => {
  const db = fakeDb()
  let store = freshStore()
  await store.hydrateDocStore(db.connect)
  store.dbSave('repos.json', [{ id: 'r1' }])
  await store.flushDocStore()
  store.dbSave('repos.json', [])
  await store.flushDocStore()
  store = freshStore()
  await store.hydrateDocStore(db.connect)
  assert.deepEqual(store.dbLoad('repos.json'), [])
  store.dbSave('repos.json', [{ id: 'r2' }])
  await store.flushDocStore()
  assert.deepEqual(db.rows('repos').map(r => r.id), ['r2'], 'the empty marker is replaced by real rows')
  store.resetDocStore()
})

test('audit events append to Postgres and keep newest-first reads', async () => {
  const db = fakeDb()
  const store = freshStore()
  await store.hydrateDocStore(db.connect)
  const audit = load('src/lib/audit-store.ts', { '@/lib/doc-store': store })
  audit.recordAudit('admin', 'login', 'success')
  audit.recordAudit('admin', 'pipeline.update', 'success', 'p1')
  await store.flushDocStore()
  assert.deepEqual(audit.readAudit(10).map(e => e.action), ['pipeline.update', 'login'])
  assert.equal(db.rows('audit').length, 2)
  store.resetDocStore()
})

test('without hydration the stores keep using data files', () => {
  const store = freshStore()
  assert.equal(store.databaseEnabled(), false)
  assert.throws(() => store.dbSave('runs.json', []), /not ready/)
})

test('pg-tool export writes back the same files that import read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-pg-export-'))
  try {
    const src = path.join(dir, 'src')
    const out = path.join(dir, 'out')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, 'runs.json'), JSON.stringify([{ id: 'a', n: 1 }, { n: 2 }, { id: 'a', n: 3 }]))
    fs.writeFileSync(path.join(src, 'settings.json'), JSON.stringify({ publicUrl: 'https://ci', nested: { b: 1, a: 2 } }))
    fs.writeFileSync(path.join(src, 'audit.jsonl'), '{"id":"1","action":"x"}\n{"id":"2","action":"y"}\n')
    fs.writeFileSync(path.join(src, 'repos.json'), '[]')
    const db = fakeDb()
    await importData(db.client, src)
    await exportData(db.client, out)
    const before = readCollections(src)
    const after = readCollections(out)
    assert.deepEqual(after.map(c => c.collection), before.map(c => c.collection))
    for (const c of before) assert.equal(digest(after.find(a => a.collection === c.collection).rows), digest(c.rows), c.collection)
    assert.ok(fs.existsSync(path.join(out, 'audit.jsonl')))
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'repos.json'), 'utf8')), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function importDocs(db, collections) {
  for (const [name, value] of Object.entries(collections)) {
    const rows = Array.isArray(value) ? value.map((doc, position) => ({ id: doc.id, position, doc })) : [{ id: '_', position: 0, doc: value }]
    await db.client.query('INSERT INTO vyncicd_documents', [name, rows.map(r => r.id), rows.map(r => r.position), rows.map(r => JSON.stringify(r.doc))])
  }
}
