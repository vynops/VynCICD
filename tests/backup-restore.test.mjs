import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createBackup, restoreBackup, verifyBackup } from '../ops/backup/backup.mjs'

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-backup-'))
  const data = path.join(dir, 'data')
  fs.mkdirSync(path.join(data, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(data, 'runs.json'), '[{"id":"r1"}]')
  fs.writeFileSync(path.join(data, 'secrets.key'), 'a2V5')
  fs.writeFileSync(path.join(data, 'nested', 'x.json'), '{}')
  fs.writeFileSync(path.join(data, 'runs.json.123.tmp'), 'partial')
  return { dir, data, out: path.join(dir, 'backups') }
}

test('backup round-trips data, skips temp files, and keeps the previous data on restore', () => {
  const { dir, data, out } = workspace()
  try {
    const { archive, files } = createBackup({ dataDir: data, outDir: out, now: new Date('2026-01-01T00:00:00Z') })
    assert.equal(files, 3)
    fs.writeFileSync(path.join(data, 'runs.json'), '[]')
    fs.writeFileSync(path.join(data, 'new.json'), 'after-backup')

    const result = restoreBackup({ archive, dataDir: data, now: new Date('2026-01-02T00:00:00Z') })
    assert.equal(fs.readFileSync(path.join(data, 'runs.json'), 'utf8'), '[{"id":"r1"}]')
    assert.equal(fs.readFileSync(path.join(data, 'secrets.key'), 'utf8'), 'a2V5')
    assert.equal(fs.existsSync(path.join(data, 'new.json')), false)
    assert.equal(fs.existsSync(path.join(data, 'runs.json.123.tmp')), false)
    assert.equal(fs.existsSync(path.join(data, 'BACKUP-MANIFEST.json')), false)
    assert.equal(fs.readFileSync(path.join(result.previous, 'new.json'), 'utf8'), 'after-backup')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a modified archive fails verification and leaves data untouched', () => {
  const { dir, data, out } = workspace()
  try {
    const { archive } = createBackup({ dataDir: data, outDir: out })
    const bytes = fs.readFileSync(archive)
    bytes[bytes.length - 5] ^= 0xff
    fs.writeFileSync(archive, bytes)
    assert.throws(() => restoreBackup({ archive, dataDir: data }), /checksum mismatch/)
    assert.equal(fs.readFileSync(path.join(data, 'runs.json'), 'utf8'), '[{"id":"r1"}]')
    fs.rmSync(`${archive}.sha256`)
    assert.throws(() => verifyBackup(archive, path.join(out, '.v-')), /Missing checksum/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('retention keeps only the newest archives', () => {
  const { dir, data, out } = workspace()
  try {
    for (let day = 1; day <= 4; day++) createBackup({ dataDir: data, outDir: out, keep: 2, now: new Date(`2026-01-0${day}T00:00:00Z`) })
    assert.deepEqual(fs.readdirSync(out).sort(), [
      'vyncicd-data-20260103T000000Z.tar.gz', 'vyncicd-data-20260103T000000Z.tar.gz.sha256',
      'vyncicd-data-20260104T000000Z.tar.gz', 'vyncicd-data-20260104T000000Z.tar.gz.sha256',
    ])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
