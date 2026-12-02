import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { createPackage, compare, canonical, sha256, verifyPackage, releasePath } from '../ops/updater/protocol.mjs'
import { atomicJSON, readState, saveState, readJSON, lock, loadConfig } from '../ops/updater/store.mjs'
import { enrollBaseline, checkRelease, approve, confirmationFor } from '../ops/updater/service.mjs'
import { installQueued } from '../ops/updater/worker.mjs'

const keys = crypto.generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
const firstCommit = 'a'.repeat(40), secondCommit = 'b'.repeat(40)
const metadata = (version, commit) => ({
  version, commit, publishedAt: version === 'v1.0.0' ? '2026-11-01T00:00:00Z' : '2026-12-01T00:00:00Z',
  dataCompatibility: { confirmed: true, migrations: false, statement: 'No data format, configuration or migration changes.' },
})

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-updater-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'app'), nextRoot = path.join(directory, 'publisher'), stateDir = path.join(directory, 'state')
  fs.mkdirSync(root)
  fs.mkdirSync(stateDir)
  fs.mkdirSync(path.join(root, 'src'))
  fs.mkdirSync(path.join(root, 'data'))
  fs.mkdirSync(path.join(root, '.next'))
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"build":"node build.cjs"}}')
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}')
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'original')
  fs.writeFileSync(path.join(root, 'src', 'old.js'), 'deleted in next')
  fs.writeFileSync(path.join(root, '.next', 'BUILD_ID'), 'original-build')
  fs.writeFileSync(path.join(root, '.env.local'), 'SYNTHETIC_CLIENT_SECRET')
  atomicJSON(path.join(root, 'data', 'users.json'), [{
    id: 'test-admin', role: 'admin', superAdmin: true, active: true, mustChangePassword: false, sessionVersion: 2,
  }])
  fs.writeFileSync(path.join(root, 'data', 'client.json'), '{"preserve":true}')
  const baseline = createPackage(root, metadata('v1.0.0', firstCommit), privateKey)
  fs.cpSync(root, nextRoot, { recursive: true })
  fs.writeFileSync(path.join(nextRoot, 'src', 'app.js'), 'updated')
  fs.writeFileSync(path.join(nextRoot, 'src', 'added.js'), 'new')
  fs.unlinkSync(path.join(nextRoot, 'src', 'old.js'))
  const bundle = createPackage(nextRoot, metadata('v1.1.0', secondCommit), privateKey)
  const config = { root, stateDir, publicKey, enabled: false, healthUrl: 'http://127.0.0.1:3050/api/health' }
  return { directory, root, nextRoot, stateDir, config, baseline, bundle }
}

async function queue(f, bundle = f.bundle) {
  enrollBaseline(f.config, f.baseline)
  const status = await checkRelease(f.config, 'test-admin', true, async () => bundle)
  assert.ok(status.verification, status.check?.error)
  const state = readState(f.config)
  state.job = {
    id: crypto.randomUUID(), status: 'queued', stage: 'approved', approvedAt: Date.now(),
    actor: { id: 'test-admin', sessionVersion: 2 }, verification: state.verification,
    release: { manifest: bundle.manifest, signature: bundle.signature }, error: null,
  }
  state.verification = null
  f.config.enabled = true
  saveState(f.config, state)
}

function commands(f, onCommand = () => {}) {
  const seen = []
  return {
    seen,
    execute(config, executable, args, commit) {
      seen.push([executable, ...args, commit])
      onCommand(executable, args, commit)
      if (executable === 'npm') {
        fs.mkdirSync(path.join(f.root, '.next'), { recursive: true })
        fs.writeFileSync(path.join(f.root, '.next', 'BUILD_ID'), 'updated-build')
      }
    },
  }
}

test('real packaging CLI produces signed no-Git package with exact SHA-256 contents', t => {
  const f = fixture(t)
  const key = path.join(f.directory, 'publisher.pem'), statement = path.join(f.directory, 'compatibility.txt')
  fs.writeFileSync(key, privateKey)
  fs.writeFileSync(statement, 'Publisher confirms no migrations and unchanged data formats.')
  const output = path.join(f.directory, 'release.json')
  const result = spawnSync(process.execPath, [
    path.resolve('ops', 'updater', 'release.mjs'), f.root, output, 'v1.0.0', firstCommit, statement,
  ], { encoding: 'utf8', env: { ...process.env, VYNCICD_RELEASE_KEY_FILE: key } })
  assert.equal(result.status, 0, result.stderr)
  const packaged = readJSON(output)
  assert.equal(verifyPackage(packaged, publicKey).commit, firstCommit)
  assert.equal(packaged.manifest.files['src/app.js'].sha256, sha256('original'))
  assert.ok(Number.isFinite(Date.parse(packaged.manifest.publishedAt)))
  assert.equal(Object.keys(packaged.files).some(name => name.startsWith('data/') || name.includes('.env')), false)
  assert.ok(fs.existsSync(`${output}.manifest.json`))
  packaged.files['src/app.js'] = Buffer.from('tampered').toString('base64')
  assert.throws(() => verifyPackage(packaged, publicKey), /hash mismatch/)
  packaged.manifest.version = 'v9.0.0'
  assert.throws(() => verifyPackage(packaged, publicKey), /signature/)
})

test('actual product checkout packages all application routes without data or environment files', () => {
  const bundle = createPackage(process.cwd(), metadata('v1.0.0', firstCommit), privateKey)
  verifyPackage(bundle, publicKey)
  assert.ok(bundle.files['src/lib/data-store.ts'])
  assert.ok(bundle.files['src/app/api/runs/[id]/route.ts'])
  assert.ok(bundle.files['src/app/(dashboard)/settings/page.tsx'])
  assert.ok(bundle.files['ops/updater/designate-super-admin.mjs'])
  assert.equal(Object.keys(bundle.files).some(name => name.startsWith('data/') || name.startsWith('.env')), false)
})

test('offline designation accepts one existing admin, audits it, and refuses privilege escalation', t => {
  const f = fixture(t)
  const filename = path.join(f.root, 'data', 'users.json')
  const users = [
    { id: 'legacy', email: 'legacy@example.test', role: 'admin' },
    { id: 'other', email: 'other@example.test', role: 'admin', active: true },
    { id: 'viewer', email: 'viewer@example.test', role: 'viewer', active: true },
    { id: 'inactive', email: 'inactive@example.test', role: 'admin', active: false },
  ]
  atomicJSON(filename, users)
  const script = path.resolve('ops', 'updater', 'designate-super-admin.mjs')
  const run = email => spawnSync(process.execPath, [script, email], { cwd: f.root, encoding: 'utf8' })
  assert.notEqual(run('viewer@example.test').status, 0)
  assert.notEqual(run('inactive@example.test').status, 0)
  assert.deepEqual(readJSON(filename), users)

  const auditLock = path.join(f.root, 'data', 'audit.jsonl.lock')
  fs.mkdirSync(auditLock)
  assert.notEqual(run('legacy@example.test').status, 0)
  assert.deepEqual(readJSON(filename), users)
  fs.rmdirSync(auditLock)

  const designated = run('LEGACY@example.test')
  assert.equal(designated.status, 0, designated.stderr)
  const after = readJSON(filename)
  assert.deepEqual(after[0], {
    ...users[0], superAdmin: true, active: true, mustChangePassword: false, sessionVersion: 1,
  })
  assert.deepEqual(after.slice(1), users.slice(1))
  const audit = fs.readFileSync(path.join(f.root, 'data', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(audit.map(event => [event.action, event.result]), [
    ['user.super_admin.designate', 'requested'], ['user.super_admin.designate', 'succeeded'],
  ])
  assert.equal(run('legacy@example.test').status, 0)
  assert.notEqual(run('other@example.test').status, 0)
  assert.deepEqual(readJSON(filename), after)
})

test('designation preserves the legacy default-account password-change requirement', t => {
  for (const [password, restricted] of [['changeme', true], ['already-changed-password', false]]) {
    const f = fixture(t)
    const filename = path.join(f.root, 'data', 'users.json')
    const salt = 'synthetic-salt'
    atomicJSON(filename, [{
      id: 'legacy-default', email: 'admin@vyncicd.local', role: 'admin',
      passwordSalt: salt, passwordHash: crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex'),
    }])
    const result = spawnSync(process.execPath, [
      path.resolve('ops', 'updater', 'designate-super-admin.mjs'), 'admin@vyncicd.local',
    ], { cwd: f.root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readJSON(filename)[0].mustChangePassword, restricted)
  }
})

test('baseline is mandatory, signed and exact; failed checks are explicitly reported', async t => {
  const f = fixture(t)
  let result = await checkRelease(f.config, 'admin', true, async () => f.bundle)
  assert.equal(result.check.status, 'failed')
  assert.match(result.check.error, /baseline/)
  assert.equal(result.verification, null)
  fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'client customization')
  assert.throws(() => enrollBaseline(f.config, f.baseline), /do not match/)
  fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'original')
  enrollBaseline(f.config, f.baseline)
  result = await checkRelease(f.config, 'admin', true, async () => { throw new Error('GitHub unavailable') })
  assert.equal(result.check.status, 'failed')
  assert.equal(result.installed.version, 'v1.0.0')
  assert.equal(result.check.error, 'GitHub unavailable')
})

test('read-only verification lists additions, changes and deletions without changing client files', async t => {
  const f = fixture(t)
  enrollBaseline(f.config, f.baseline)
  const result = await checkRelease(f.config, 'admin', true, async () => f.bundle)
  assert.deepEqual(result.check.diff, {
    added: ['src/added.js'], changed: ['src/app.js'], deleted: ['src/old.js'], conflicts: [], blocked: [],
  })
  assert.equal(result.verification.confirmation, confirmationFor(f.bundle.manifest))
  assert.equal(fs.readFileSync(path.join(f.root, 'src', 'app.js'), 'utf8'), 'original')
  assert.equal(fs.readFileSync(path.join(f.root, '.next', 'BUILD_ID'), 'utf8'), 'original-build')
  assert.throws(() => approve(f.config, { id: 'admin' }, result.verification.id, result.verification.confirmation), /disabled/)
})

test('local edits, unknown application files, dependency and unconfirmed migration releases are blocked', async t => {
  const f = fixture(t)
  enrollBaseline(f.config, f.baseline)
  fs.writeFileSync(path.join(f.root, 'src', 'custom.js'), 'client file')
  fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'client edit')
  let result = await checkRelease(f.config, 'admin', true, async () => f.bundle)
  assert.deepEqual(new Set(result.check.diff.conflicts), new Set(['src/custom.js', 'src/app.js']))
  assert.equal(result.verification, null)
  fs.unlinkSync(path.join(f.root, 'src', 'custom.js'))
  fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'original')
  fs.writeFileSync(path.join(f.nextRoot, 'package-lock.json'), '{"changedDependencies":true}')
  const unsafe = createPackage(f.nextRoot, {
    ...metadata('v1.1.0', secondCommit), dataCompatibility: { confirmed: false, migrations: true, statement: '' },
  }, privateKey)
  result = await checkRelease(f.config, 'admin', true, async () => unsafe)
  assert.ok(result.check.diff.blocked.includes('package-lock.json'))
  assert.equal(result.verification, null)
})

test('protected paths, symlinks, invalid signatures and lock stealing fail closed', async t => {
  const f = fixture(t)
  for (const name of ['../data/users.json', 'data/settings.json', 'src/../file', 'src/migrations/001.sql', 'src/.env', 'public/private.key']) {
    assert.throws(() => releasePath(name), /protected|allowlist/)
  }
  const tampered = structuredClone(f.bundle)
  tampered.signature = crypto.randomBytes(64).toString('base64')
  assert.throws(() => verifyPackage(tampered, publicKey), /signature/)
  const release = lock(f.config)
  assert.throws(() => lock(f.config), /locked/)
  release()
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(f.directory, 'outside'), path.join(f.root, 'src', 'link.js'))
    assert.throws(() => compare(f.root, f.baseline.manifest, f.bundle.manifest), /Unsafe/)
  }
})

test('worker applies only changed application files, retains backup, preserves data and advances trusted baseline', async t => {
  const f = fixture(t)
  await queue(f)
  const runner = commands(f)
  await installQueued(f.config, runner.execute, async (_config, commit) => assert.equal(commit, secondCommit))
  const state = readState(f.config)
  assert.equal(state.job.status, 'succeeded', state.job.error)
  assert.equal(fs.readFileSync(path.join(f.root, 'src', 'app.js'), 'utf8'), 'updated')
  assert.equal(fs.readFileSync(path.join(f.root, 'src', 'added.js'), 'utf8'), 'new')
  assert.equal(fs.existsSync(path.join(f.root, 'src', 'old.js')), false)
  assert.equal(fs.readFileSync(path.join(f.root, 'data', 'client.json'), 'utf8'), '{"preserve":true}')
  assert.equal(fs.readFileSync(path.join(f.root, '.env.local'), 'utf8'), 'SYNTHETIC_CLIENT_SECRET')
  assert.equal(state.baseline.manifest.commit, secondCommit)
  assert.equal(fs.readFileSync(path.join(f.stateDir, state.job.id, 'files', 'src', 'app.js'), 'utf8'), 'original')
  assert.deepEqual(runner.seen.map(call => call.slice(0, -1)), [
    ['pm2', 'jlist'], ['pm2', 'stop', 'vyncicd'], ['npm', 'run', 'build'],
    ['pm2', 'restart', 'vyncicd', '--update-env'], ['pm2', 'jlist'], ['pm2', 'save'],
  ])
})

for (const failure of ['build', 'restart', 'health']) {
  test(`${failure} failure restores original files and build, including deleted files, before restarting`, async t => {
    const f = fixture(t)
    await queue(f)
    const runner = commands(f, (executable, args, commit) => {
      if (failure === 'build' && executable === 'npm') throw new Error('Synthetic build failure')
      if (failure === 'restart' && executable === 'pm2' && args[0] === 'restart' && commit === secondCommit) {
        throw new Error('Synthetic restart failure')
      }
    })
    await installQueued(f.config, runner.execute, async (_config, commit) => {
      if (failure === 'health' && commit === secondCommit) throw new Error('Synthetic health failure')
    })
    const state = readState(f.config)
    assert.equal(state.job.status, 'rolled-back', state.job.error)
    assert.equal(state.baseline.manifest.commit, firstCommit)
    assert.equal(fs.readFileSync(path.join(f.root, 'src', 'app.js'), 'utf8'), 'original')
    assert.equal(fs.readFileSync(path.join(f.root, 'src', 'old.js'), 'utf8'), 'deleted in next')
    assert.equal(fs.existsSync(path.join(f.root, 'src', 'added.js')), false)
    assert.equal(fs.readFileSync(path.join(f.root, '.next', 'BUILD_ID'), 'utf8'), 'original-build')
    assert.equal(runner.seen.at(-2).at(-1), firstCommit)
  })
}

test('worker revalidates approval, files, authorization and disabled configuration before touching app', async t => {
  for (const condition of ['conflict', 'revoked', 'designation-revoked', 'ambiguous-designation', 'session-revoked', 'disabled', 'expired', 'tampered']) {
    const f = fixture(t)
    await queue(f)
    const state = readState(f.config)
    if (condition === 'conflict') fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'local customization')
    if (condition === 'revoked') atomicJSON(path.join(f.root, 'data', 'users.json'), [])
    if (condition === 'designation-revoked') atomicJSON(path.join(f.root, 'data', 'users.json'), [{
      id: 'test-admin', role: 'admin', superAdmin: false, active: true, mustChangePassword: false, sessionVersion: 2,
    }])
    if (condition === 'session-revoked') atomicJSON(path.join(f.root, 'data', 'users.json'), [{
      id: 'test-admin', role: 'admin', superAdmin: true, active: true, mustChangePassword: false, sessionVersion: 3,
    }])
    if (condition === 'ambiguous-designation') atomicJSON(path.join(f.root, 'data', 'users.json'), [
      { id: 'test-admin', role: 'admin', superAdmin: true, active: true, mustChangePassword: false, sessionVersion: 2 },
      { id: 'second-admin', role: 'admin', superAdmin: true, active: true, mustChangePassword: false, sessionVersion: 0 },
    ])
    if (condition === 'disabled') f.config.enabled = false
    if (condition === 'expired') { state.job.approvedAt = 0; saveState(f.config, state) }
    if (condition === 'tampered') {
      const filename = path.join(f.stateDir, `${state.job.verification.id}.release.json`)
      const bundle = readJSON(filename)
      bundle.files['src/app.js'] = Buffer.from('tampered').toString('base64')
      atomicJSON(filename, bundle)
    }
    const runner = commands(f)
    await installQueued(f.config, runner.execute, async () => {})
    assert.equal(readState(f.config).job.status, 'failed', condition)
    assert.equal(runner.seen.length, 0, condition)
  }
})

test('unsafe commands and concurrent rollback conflicts require manual recovery, not a success-shaped fallback', async t => {
  for (const unsafe of [false, true]) {
    const f = fixture(t)
    await queue(f)
    const runner = commands(f, executable => {
      if (executable === 'npm') {
        if (!unsafe) fs.writeFileSync(path.join(f.root, 'src', 'app.js'), 'concurrent edit')
        const error = new Error('Synthetic failure')
        error.unsafe = unsafe
        throw error
      }
    })
    await installQueued(f.config, runner.execute, async () => {})
    const state = readState(f.config)
    assert.equal(state.job.status, 'manual-recovery')
    assert.equal(state.baseline.manifest.commit, firstCommit)
    assert.ok(state.audit.some(event => event.action === 'installation.failed'))
    if (!unsafe) assert.equal(fs.readFileSync(path.join(f.root, 'src', 'app.js'), 'utf8'), 'concurrent edit')
  }
})

test('configuration keeps trust and state outside application and does not enable implicitly', t => {
  const f = fixture(t)
  const key = path.join(f.directory, 'publisher.pub')
  fs.writeFileSync(key, publicKey)
  const filename = path.join(f.directory, 'config.json')
  atomicJSON(filename, { root: f.root, stateDir: f.stateDir, publicKeyFile: key, healthUrl: f.config.healthUrl })
  assert.equal(loadConfig(filename).enabled, false)
  atomicJSON(filename, { root: f.root, stateDir: f.root, publicKeyFile: key, healthUrl: f.config.healthUrl })
  assert.throws(() => loadConfig(filename), /outside application/)
})
