import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DDL_STEPS, importData, migrate, readCollections, verifyData } from '../ops/postgres/pg-tool.mjs'

// Minimal stand-in for the documents table. Keys are reversed on store to mimic jsonb key reordering.
function fakeClient({ failOn } = {}) {
  let table = new Map()
  let snapshot = null
  const versions = new Set()
  const reorder = value => Array.isArray(value) ? value.map(reorder)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).reverse().map(k => [k, reorder(value[k])])) : value
  return {
    table: () => table,
    async query(sql, params = []) {
      if (sql === 'BEGIN') { snapshot = new Map(table); return { rows: [] } }
      if (sql === 'COMMIT') { snapshot = null; return { rows: [] } }
      if (sql === 'ROLLBACK') { table = snapshot; snapshot = null; return { rows: [] } }
      if (sql.startsWith('SELECT version')) return { rows: [...versions].map(version => ({ version })) }
      if (sql.startsWith('INSERT INTO vyncicd_schema_versions')) { versions.add(params[0]); return { rows: [] } }
      if (sql.startsWith('DELETE FROM vyncicd_documents')) {
        for (const key of [...table.keys()]) if (key.startsWith(`${params[0]}\u0000`)) table.delete(key)
        return { rows: [] }
      }
      if (sql.includes('INSERT INTO vyncicd_documents')) {
        if (failOn === params[0]) throw new Error('insert failed')
        const [collection, ids, positions, docs] = params
        ids.forEach((id, i) => table.set(`${collection}\u0000${id}`, { collection, id, position: positions[i], doc: reorder(JSON.parse(docs[i])) }))
        return { rows: [] }
      }
      if (sql.startsWith('SELECT id, position, doc')) {
        return { rows: [...table.values()].filter(r => r.collection === params[0]).sort((a, b) => a.position - b.position) }
      }
      return { rows: [] }
    },
  }
}

function dataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-pg-'))
  fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify([{ id: 'r2', b: 1, a: { y: 1, x: [1, { k: 'v' }] } }, { id: 'r1' }, { id: 'r1', dup: true }, { noId: 1 }]))
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ timezone: 'UTC', productionBranch: 'main' }))
  fs.writeFileSync(path.join(dir, 'audit.jsonl'), '{"a":1}\n\n{"a":2}\n')
  fs.writeFileSync(path.join(dir, 'secrets.key'), 'never-imported')
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored')
  return dir
}

test('data files map to collections with stable ids and never include the encryption key', () => {
  const dir = dataDir()
  try {
    const collections = Object.fromEntries(readCollections(dir).map(c => [c.collection, c.rows]))
    assert.deepEqual(Object.keys(collections).sort(), ['audit', 'runs', 'settings'])
    assert.deepEqual(collections.runs.map(r => r.id), ['r2', 'r1', '#2', '#3'])
    assert.deepEqual(collections.settings.map(r => r.id), ['_'])
    assert.equal(collections.audit.length, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('migrate is idempotent and import then verify matches despite jsonb key reordering', async () => {
  const dir = dataDir()
  try {
    const client = fakeClient()
    assert.deepEqual(await migrate(client), DDL_STEPS.map(s => s.version))
    assert.deepEqual(await migrate(client), [])
    await importData(client, dir)
    await importData(client, dir)
    assert.equal(client.table().size, 7)
    assert.ok((await verifyData(client, dir)).every(r => r.match))

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ timezone: 'Asia/Kolkata', productionBranch: 'main' }))
    const drift = await verifyData(client, dir)
    assert.deepEqual(drift.filter(r => !r.match).map(r => r.collection), ['settings'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a failed import rolls back and leaves previously imported data intact', async () => {
  const dir = dataDir()
  try {
    const client = fakeClient()
    await importData(client, dir)
    const before = new Map(client.table())
    const failing = fakeClient({ failOn: 'settings' })
    await importData(failing, dir).catch(() => {})
    assert.equal(failing.table().size, 0)
    assert.deepEqual(client.table(), before)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
