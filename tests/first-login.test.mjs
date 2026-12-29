import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { NextRequest } = require('next/server')
const { SignJWT } = require('jose')
const root = fileURLToPath(new URL('..', import.meta.url))
const environmentKeys = ['VYNCICD_SECRET', 'RUNNER_SECRET', 'VYNCICD_ADMIN_EMAIL', 'VYNCICD_ADMIN_PASSWORD']

async function isolated(run) {
  const cwd = process.cwd()
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-first-login-'))
  const environment = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]))
  process.chdir(directory)
  process.env.VYNCICD_SECRET = 'synthetic-test-signing-secret-not-for-use'
  process.env.RUNNER_SECRET = 'synthetic-test-runner-secret-not-for-use'
  delete process.env.VYNCICD_ADMIN_EMAIL
  delete process.env.VYNCICD_ADMIN_PASSWORD
  const modules = new Map()
  const auditEvents = []
  const pipelineData = {
    pipelines: [],
    repos: [{ id: 'repo-1', fullName: 'owner/repo', cloneUrl: 'https://example.test/repo.git', provider: 'github' }],
    runs: [],
  }
  let cookie

  function load(...parts) {
    const filename = path.join(root, ...parts)
    if (modules.has(filename)) return modules.get(filename).exports
    const compiled = new Module(filename)
    compiled.filename = filename
    compiled.paths = Module._nodeModulePaths(path.dirname(filename))
    modules.set(filename, compiled)
    const originalRequire = compiled.require.bind(compiled)
    compiled.require = name => {
      if (name === '@/lib/user-store') return load('src', 'lib', 'user-store.ts')
      if (name === '@/lib/auth') return load('src', 'lib', 'auth.ts')
      if (name === '@/lib/pipeline-dispatch') return load('src', 'lib', 'pipeline-dispatch.ts')
      if (name === '@/lib/clusters') return load('src', 'lib', 'clusters.ts')
      if (name === '@/lib/updater-server') return {
        loadConfig: () => ({}), updaterStatus: () => ({ enabled: false }),
        checkRelease: async () => ({ enabled: false }), approve: () => ({ job: { status: 'queued' } }),
      }
      if (name === 'next/navigation') return { redirect: url => { throw new Error(`redirect:${url}`) } }
      if (name === '@/components/layout/DashboardLayout' || name === './PasswordChangeForm') {
        return { __esModule: true, default: () => null }
      }
      if (name === 'next/headers') return { cookies: async () => ({ get: () => cookie ? { value: cookie } : undefined }) }
      if (name === '@/lib/seed') return { seedIfEmpty() {} }
      if (name === '@/lib/audit-store') return {
        recordAuditBestEffort: (...event) => auditEvents.push(event),
      }
      if (name === '@/lib/data-store') return {
        loadRuns: () => [{ id: 'test-run', stages: [] }], loadEnvironments: () => [], loadClusters: () => [],
        loadPipelines: () => pipelineData.pipelines, savePipelines: value => { pipelineData.pipelines = value },
        loadRepos: () => pipelineData.repos, addRun: value => {
          const run = { ...value, id: `run-${pipelineData.runs.length + 1}` }
          pipelineData.runs.push(run)
          return run
        },
        updateRun: (id, patch) => {
          const index = pipelineData.runs.findIndex(run => run.id === id)
          if (index < 0) return null
          pipelineData.runs[index] = { ...pipelineData.runs[index], ...patch }
          return pipelineData.runs[index]
        },
      }
      if (name === '@/lib/settings-store') return {
        getSettings: () => ({ defaultTimeoutMinutes: 30, defaultRetryCount: 1, giteaUrl: 'http://gitea.test', giteaToken: 'synthetic-gitea-token' }),
      }
      if (name === '@/lib/jenkins') return { triggerJenkinsJob: async () => ({ queueUrl: 'synthetic-queue' }) }
      if (name === '@/lib/argocd') return { syncArgoApplication: async () => {} }
      if (name === '@/lib/oncall-store' || name === '@/lib/notifier') return {}
      if (name.startsWith('@/lib/')) return load('src', 'lib', `${name.slice(6)}.ts`)
      return originalRequire(name)
    }
    compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
        esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
      },
      fileName: filename,
    }).outputText, filename)
    return compiled.exports
  }

  function request(url, token, body, headers = {}) {
    return new NextRequest(`http://localhost:3050${url}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { cookie: `vyncicd_session=${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  try {
    await run({ load, request, directory, auditEvents, pipelineData, setCookie: token => { cookie = token } })
  } finally {
    process.chdir(cwd)
    for (const key of environmentKeys) {
      if (environment[key] === undefined) delete process.env[key]
      else process.env[key] = environment[key]
    }
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

async function bootstrap(fixture) {
  const login = fixture.load('src', 'app', 'api', 'auth', 'login', 'route.ts')
  const response = await login.POST(fixture.request('/api/auth/login', undefined, {
    email: 'admin@vyncicd.local', password: 'changeme',
  }))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).mustChangePassword, true)
  return response.cookies.get('vyncicd_session').value
}

test('bootstrap login is restricted on APIs, dashboard navigation and direct run/log reads', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  assert.ok(fixture.auditEvents.some(([actor, action, result]) => action === 'auth.login' && result === 'succeeded'))
  const auth = fixture.load('src', 'lib', 'auth.ts')
  const users = fixture.load('src', 'lib', 'user-store.ts')
  const id = users.listUsers()[0].id
  assert.equal(users.isSuperAdmin(users.listUsers()[0]), true)
  users.seedDefaultAdmin()
  assert.equal(users.listUsers().length, 1)
  assert.equal(users.listUsers()[0].id, id)
  const denied = await auth.requireRole(fixture.request('/api/users', token), 'viewer')
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).code, 'PASSWORD_CHANGE_REQUIRED')

  const { middleware } = fixture.load('src', 'middleware.ts')
  const redirect = await middleware(fixture.request('/overview', token))
  assert.equal(new URL(redirect.headers.get('location')).pathname, '/change-password')
  assert.equal((await middleware(fixture.request('/api/users', token))).status, 403)
  assert.equal((await middleware(fixture.request('/change-password', token))).status, 200)
  assert.equal((await middleware(fixture.request('/api/auth/change-password', token))).status, 200)
  assert.equal((await middleware(fixture.request('/api/auth/logout', token))).status, 200)
  assert.equal((await middleware(fixture.request('/api/runs/test-run', token, undefined, {
    'x-runner-token': 'invalid',
  }))).status, 401)

  for (const parts of [
    ['src', 'app', 'api', 'runs', '[id]', 'route.ts'],
    ['src', 'app', 'api', 'runs', '[id]', 'logs', 'route.ts'],
  ]) {
    assert.equal((await fixture.load(...parts).GET(fixture.request('/api/runs/test-run', token), {
      params: Promise.resolve({ id: 'test-run' }),
    })).status, 403)
  }
  fixture.setCookie(token)
  assert.equal((await auth.getSession()).mustChangePassword, true)
  const me = fixture.load('src', 'app', 'api', 'auth', 'me', 'route.ts')
  assert.equal((await (await me.GET()).json()).mustChangePassword, true)
}))

test('invalid password changes never clear the first-login restriction', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  const endpoint = fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
  const password = 'a-new-synthetic-password'
  for (const body of [
    null,
    { currentPassword: 'changeme', newPassword: password, confirmPassword: 'mismatch' },
    { currentPassword: 'wrong', newPassword: password, confirmPassword: password },
    { currentPassword: 'changeme', newPassword: '1234567', confirmPassword: '1234567' },
    { currentPassword: 'changeme', newPassword: 'changeme', confirmPassword: 'changeme' },
    { currentPassword: 'changeme', newPassword: ' '.repeat(8), confirmPassword: ' '.repeat(8) },
    { currentPassword: 'changeme', newPassword: 'x'.repeat(129), confirmPassword: 'x'.repeat(129) },
  ]) {
    const response = await endpoint.POST(fixture.request('/api/auth/change-password', token, body))
    assert.equal(response.status, 400)
    assert.equal(fixture.load('src', 'lib', 'user-store.ts').listUsers()[0].mustChangePassword, true)
  }
  const malformed = new NextRequest('http://localhost:3050/api/auth/change-password', {
    method: 'POST', headers: { cookie: `vyncicd_session=${token}` }, body: '{',
  })
  assert.equal((await endpoint.POST(malformed)).status, 400)
  assert.equal((await endpoint.POST(fixture.request('/api/auth/change-password', undefined, {}))).status, 401)
}))

test('password change unlocks only the signed-in user and revokes earlier sessions', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  const users = fixture.load('src', 'lib', 'user-store.ts')
  const other = users.createUser({
    email: 'other@example.test', name: 'Other', role: 'viewer', password: 'another-synthetic-password',
  })
  const password = 'NewPass8'
  const endpoint = fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
  const response = await endpoint.POST(fixture.request('/api/auth/change-password', token, {
    currentPassword: 'changeme', newPassword: password, confirmPassword: password,
    id: other.id, role: 'viewer', active: false, mustChangePassword: true,
  }))
  assert.equal(response.status, 200)
  const renewed = response.cookies.get('vyncicd_session').value
  const auth = fixture.load('src', 'lib', 'auth.ts')
  assert.equal(await auth.getSessionFromRequest(fixture.request('/api/users', token)), null)
  fixture.setCookie(token)
  assert.equal(await auth.getSession(), null)
  const session = await auth.getSessionFromRequest(fixture.request('/api/users', renewed))
  assert.equal(session.mustChangePassword, false)
  assert.equal(session.sessionVersion, 1)
  assert.equal(session.role, 'admin')
  assert.equal((await auth.requireRole(fixture.request('/api/users', renewed), 'admin')).id, session.id)
  assert.equal((await endpoint.POST(fixture.request('/api/auth/change-password', token, {}))).status, 401)
  assert.equal((await endpoint.POST(fixture.request('/api/auth/change-password', renewed, {}))).status, 409)
  const otherAfter = users.findUserById(other.id)
  assert.equal(users.verifyPassword('another-synthetic-password', otherAfter.passwordHash, otherAfter.passwordSalt), true)
  assert.equal(otherAfter.role, 'viewer')
  const login = fixture.load('src', 'app', 'api', 'auth', 'login', 'route.ts')
  assert.equal((await login.POST(fixture.request('/api/auth/login', undefined, {
    email: 'admin@vyncicd.local', password: 'changeme',
  }))).status, 401)
  assert.ok(fixture.auditEvents.some(([, action, result]) => action === 'auth.login' && result === 'failed'))
  const loggedIn = await login.POST(fixture.request('/api/auth/login', undefined, {
    email: 'admin@vyncicd.local', password,
  }))

  assert.equal(loggedIn.status, 200)
  assert.equal((await loggedIn.json()).mustChangePassword, false)
  users.updateUser(session.id, { password: 'an-operator-reset-password' })
  assert.equal(await auth.getSessionFromRequest(fixture.request('/api/users', renewed)), null)
}))

test('user administration records changes and rejected super-admin elevation without passwords', () => isolated(async fixture => {
  const initialToken = await bootstrap(fixture)
  const changed = await fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
    .POST(fixture.request('/api/auth/change-password', initialToken, {
      currentPassword: 'changeme', newPassword: 'A-new-synthetic-password', confirmPassword: 'A-new-synthetic-password',
    }))
  const token = changed.cookies.get('vyncicd_session').value
  const users = fixture.load('src', 'app', 'api', 'users', 'route.ts')
  const created = await users.POST(fixture.request('/api/users', token, {
    email: 'member@example.test', name: 'Member', password: 'synthetic-user-password', role: 'editor',
  }))
  assert.equal(created.status, 201)
  const member = await created.json()
  assert.ok(fixture.auditEvents.some(([actor, action, result, detail]) =>
    actor === fixture.load('src', 'lib', 'user-store.ts').listUsers()[0].id
    && action === 'user.create' && result === 'succeeded' && detail.includes(member.id)))

  const userRoute = fixture.load('src', 'app', 'api', 'users', '[id]', 'route.ts')
  const elevated = await userRoute.PATCH(fixture.request(`/api/users/${member.id}`, token, { superAdmin: true }), {
    params: Promise.resolve({ id: member.id }),
  })
  assert.equal(elevated.status, 403)
  const denial = fixture.auditEvents.find(([, action, result]) => action === 'user.update' && result === 'denied')
  assert.ok(denial)
  assert.equal(JSON.stringify(fixture.auditEvents).includes('synthetic-user-password'), false)
}))

test('pipeline changes and run triggers are audited without logging stage commands', () => isolated(async fixture => {
  const initialToken = await bootstrap(fixture)
  const changed = await fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
    .POST(fixture.request('/api/auth/change-password', initialToken, {
      currentPassword: 'changeme', newPassword: 'A-new-synthetic-password', confirmPassword: 'A-new-synthetic-password',
    }))
  const token = changed.cookies.get('vyncicd_session').value
  const pipelines = fixture.load('src', 'app', 'api', 'pipelines', 'route.ts')
  const created = await pipelines.POST(fixture.request('/api/pipelines', token, {
    name: 'Synthetic pipeline', repoId: 'repo-1', branch: 'main', executionMode: 'native',
    stages: [{ name: 'Build', type: 'build', run: 'echo synthetic-secret-command' }],
  }))
  assert.equal(created.status, 201)
  const pipeline = await created.json()
  const trigger = fixture.load('src', 'app', 'api', 'pipelines', '[id]', 'trigger', 'route.ts')
  const response = await trigger.POST(fixture.request(`/api/pipelines/${pipeline.id}/trigger`, token, {}), {
    params: Promise.resolve({ id: pipeline.id }),
  })
  assert.equal(response.status, 201)
  assert.ok(fixture.auditEvents.some(([actor, action, result, detail]) =>
    action === 'pipeline.create' && result === 'succeeded' && detail.includes(pipeline.id)))
  assert.ok(fixture.auditEvents.some(([actor, action, result, detail]) =>
    actor === fixture.load('src', 'lib', 'user-store.ts').listUsers()[0].id
    && action === 'pipeline.run.trigger' && result === 'succeeded' && detail.includes('run-1')))
  assert.equal(JSON.stringify(fixture.auditEvents).includes('synthetic-secret-command'), false)
}))

test('persisted restriction wins over JWT claims while valid runner access is preserved', () => isolated(async fixture => {
  await bootstrap(fixture)
  const auth = fixture.load('src', 'lib', 'auth.ts')
  const user = fixture.load('src', 'lib', 'user-store.ts').listUsers()[0]
  const token = await auth.createSession({
    id: user.id, email: user.email, name: user.name, role: user.role,
    mustChangePassword: false, sessionVersion: user.sessionVersion,
  })
  assert.equal((await auth.requireRole(fixture.request('/api/users', token), 'admin')).status, 403)
  const { middleware } = fixture.load('src', 'middleware.ts')
  const runs = fixture.load('src', 'app', 'api', 'runs', '[id]', 'route.ts')
  assert.equal((await runs.GET(fixture.request('/api/runs/test-run', token), {
    params: Promise.resolve({ id: 'test-run' }),
  })).status, 403)
  const runnerRequest = fixture.request('/api/runs/test-run', undefined, undefined, {
    'x-runner-token': process.env.RUNNER_SECRET,
  })
  assert.equal((await middleware(runnerRequest)).status, 200)
  assert.equal((await runs.GET(runnerRequest, { params: Promise.resolve({ id: 'test-run' }) })).status, 200)
  process.env.RUNNER_SECRET = ''
  assert.equal((await middleware(fixture.request('/api/runs/test-run', undefined, undefined, {
    'x-runner-token': 'anything',
  }))).status, 401)
}))

test('legacy defaults are restricted without resetting existing non-default accounts', () => isolated(async fixture => {
  const users = fixture.load('src', 'lib', 'user-store.ts')
  users.seedDefaultAdmin()
  const filename = path.join(fixture.directory, 'data', 'users.json')
  const records = JSON.parse(fs.readFileSync(filename, 'utf8'))
  delete records[0].mustChangePassword
  delete records[0].sessionVersion
  delete records[0].superAdmin
  fs.writeFileSync(filename, JSON.stringify(records))
  assert.equal(users.listUsers()[0].mustChangePassword, true)
  const changed = users.hashPassword('an-existing-private-password')
  Object.assign(records[0], { passwordHash: changed.hash, passwordSalt: changed.salt })
  fs.writeFileSync(filename, JSON.stringify(records))
  assert.equal(users.listUsers()[0].mustChangePassword, false)
  users.seedDefaultAdmin()
  assert.equal(users.listUsers()[0].passwordHash, changed.hash)
  assert.equal(users.isSuperAdmin(users.listUsers()[0]), false)

  const auth = fixture.load('src', 'lib', 'auth.ts')
  const oldToken = await new SignJWT({
    id: records[0].id, email: records[0].email, name: records[0].name, role: records[0].role,
  }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.VYNCICD_SECRET))
  assert.equal(await auth.verifySession(oldToken), null)
  const response = await fixture.load('src', 'middleware.ts').middleware(fixture.request('/overview', oldToken))
  assert.equal(new URL(response.headers.get('location')).pathname, '/login')
}))

test('super-admin authorization uses the current designated admin and protects its account', () => isolated(async fixture => {
  const initialToken = await bootstrap(fixture)
  const users = fixture.load('src', 'lib', 'user-store.ts')
  const auth = fixture.load('src', 'lib', 'auth.ts')
  assert.equal((await auth.requireSuperAdmin(fixture.request('/api/updater', initialToken))).status, 403)
  const password = 'a-new-synthetic-password'
  const changed = await fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
    .POST(fixture.request('/api/auth/change-password', initialToken, {
      currentPassword: 'changeme', newPassword: password, confirmPassword: password,
    }))
  const superToken = changed.cookies.get('vyncicd_session').value
  const superUser = users.listUsers()[0]
  assert.equal((await auth.requireSuperAdmin(fixture.request('/api/updater', superToken))).id, superUser.id)

  const admin = users.createUser({ email: 'admin2@example.test', name: 'Admin 2', role: 'admin', password: 'synthetic-password' })
  const adminToken = await auth.createSession({
    id: admin.id, email: admin.email, name: admin.name, role: admin.role,
    mustChangePassword: admin.mustChangePassword, sessionVersion: admin.sessionVersion,
  })
  const forged = await new SignJWT({
    id: admin.id, email: admin.email, name: admin.name, role: 'admin', superAdmin: true,
    mustChangePassword: false, sessionVersion: admin.sessionVersion,
  }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.VYNCICD_SECRET))
  assert.equal((await auth.requireSuperAdmin(fixture.request('/api/updater', forged))).status, 403)
  assert.equal(users.isSuperAdmin({ ...admin, role: 'editor', superAdmin: true }), false)
  assert.equal(users.isSuperAdmin({ ...superUser, active: false }), false)
  const updater = fixture.load('src', 'app', 'api', 'updater', 'route.ts')
  const verify = token => fixture.request('/api/updater', token, { action: 'verify' }, {
    origin: 'http://localhost:3050', host: 'localhost:3050',
  })
  assert.equal((await updater.POST(verify(adminToken))).status, 403)
  assert.equal((await updater.POST(verify(superToken))).status, 200)
  fixture.setCookie(adminToken)
  const me = fixture.load('src', 'app', 'api', 'auth', 'me', 'route.ts')
  assert.equal((await (await me.GET()).json()).superAdmin, false)
  fixture.setCookie(superToken)
  assert.equal((await (await me.GET()).json()).superAdmin, true)

  const endpoint = fixture.load('src', 'app', 'api', 'users', '[id]', 'route.ts')
  const patch = (token, id, body) => endpoint.PATCH(new NextRequest(`http://localhost:3050/api/users/${id}`, {
    method: 'PATCH', headers: { cookie: `vyncicd_session=${token}` }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) })
  assert.equal((await patch(adminToken, admin.id, { superAdmin: true })).status, 403)
  assert.equal((await patch(adminToken, superUser.id, { password: 'attacker-chosen-password' })).status, 403)
  assert.equal((await patch(adminToken, superUser.id, { active: false })).status, 403)
  assert.equal((await patch(superToken, superUser.id, { role: 'viewer' })).status, 400)
  assert.throws(() => users.updateUser(superUser.id, { active: false }), /super-admin cannot be deactivated/)
  assert.equal((await endpoint.DELETE(fixture.request('/api/users/test', adminToken), {
    params: Promise.resolve({ id: superUser.id }),
  })).status, 400)
  assert.equal(users.verifyPassword(password, users.findUserById(superUser.id).passwordHash, users.findUserById(superUser.id).passwordSalt), true)
  assert.equal((await patch(adminToken, admin.id, { name: 'Updated admin' })).status, 200)

  const create = fixture.load('src', 'app', 'api', 'users', 'route.ts')
  assert.equal((await create.POST(fixture.request('/api/users', adminToken, {
    email: 'extra@example.test', name: 'Extra', role: 'admin', password: 'synthetic-password', superAdmin: true,
  }))).status, 403)

  const filename = path.join(fixture.directory, 'data', 'users.json')
  const records = JSON.parse(fs.readFileSync(filename, 'utf8'))
  records.find(user => user.id === admin.id).superAdmin = true
  fs.writeFileSync(filename, JSON.stringify(records))
  assert.equal((await auth.requireSuperAdmin(fixture.request('/api/updater', superToken))).status, 403)
  assert.equal((await (await me.GET()).json()).superAdmin, false)
  delete records.find(user => user.id === admin.id).superAdmin
  records.find(user => user.id === superUser.id).superAdmin = false
  fs.writeFileSync(filename, JSON.stringify(records))
  assert.equal((await auth.requireSuperAdmin(fixture.request('/api/updater', superToken))).status, 403)
}))

test('custom bootstrap credentials also require a different initial password', () => isolated(async fixture => {
  process.env.VYNCICD_ADMIN_EMAIL = 'configured@example.test'
  process.env.VYNCICD_ADMIN_PASSWORD = 'a-configured-initial-password'
  const users = fixture.load('src', 'lib', 'user-store.ts')
  users.seedDefaultAdmin()
  const user = users.listUsers()[0]
  assert.equal(user.mustChangePassword, true)
  assert.equal(users.changeInitialPassword(user.id, process.env.VYNCICD_ADMIN_PASSWORD,
    process.env.VYNCICD_ADMIN_PASSWORD, user.sessionVersion).ok, false)
}))

test('server-rendered pages allow only password setup until the initial password changes', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  fixture.setCookie(token)
  const dashboard = fixture.load('src', 'app', '(dashboard)', 'layout.tsx').default
  const passwordPage = fixture.load('src', 'app', 'change-password', 'page.tsx').default
  await assert.rejects(() => dashboard({ children: null }), /redirect:\/change-password/)
  assert.ok(await passwordPage())
  fixture.setCookie(undefined)
  await assert.rejects(() => passwordPage(), /redirect:\/login/)
  const endpoint = fixture.load('src', 'app', 'api', 'auth', 'change-password', 'route.ts')
  const password = 'a-new-synthetic-password'
  const response = await endpoint.POST(fixture.request('/api/auth/change-password', token, {
    currentPassword: 'changeme', newPassword: password, confirmPassword: password,
  }))
  fixture.setCookie(response.cookies.get('vyncicd_session').value)
  assert.ok(await dashboard({ children: null }))
  await assert.rejects(() => passwordPage(), /redirect:\/overview/)
}))

test('missing runner secrets cannot bypass route authorization', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  process.env.RUNNER_SECRET = ''
  const runs = fixture.load('src', 'app', 'api', 'runs', 'route.ts')
  assert.equal((await runs.GET(fixture.request('/api/runs', token, undefined, {
    'x-runner-token': 'anything',
  }))).status, 403)
  const detail = fixture.load('src', 'app', 'api', 'runs', '[id]', 'route.ts')
  assert.equal((await detail.GET(fixture.request('/api/runs/test-run', undefined, undefined, {
    'x-runner-token': 'anything',
  }), { params: Promise.resolve({ id: 'test-run' }) })).status, 401)
  const settings = fixture.load('src', 'app', 'api', 'runner', 'settings', 'route.ts')
  assert.equal((await settings.GET(fixture.request('/api/runner/settings', token, undefined, {
    'x-runner-token': 'anything',
  }))).status, 401)
}))

test('production fails closed without a session secret and flags the public development value', () => isolated(async fixture => {
  const token = await bootstrap(fixture)
  const auth = fixture.load('src', 'lib', 'auth.ts')
  const secrets = fixture.load('src', 'lib', 'server-secrets.ts')
  const { middleware } = fixture.load('src', 'middleware.ts')
  const nodeEnv = process.env.NODE_ENV
  delete process.env.VYNCICD_SECRET
  process.env.NODE_ENV = 'production'
  try {
    assert.equal(await auth.verifySession(token), null)
    await assert.rejects(() => auth.createSession({
      id: 'u', email: 'u@test', name: 'U', role: 'admin', mustChangePassword: false, sessionVersion: 0,
    }), /VYNCICD_SECRET/)
    assert.equal((await middleware(fixture.request('/overview', token))).status, 503)

    process.env.VYNCICD_SECRET = secrets.PUBLIC_DEV_SESSION_SECRET
    assert.ok(secrets.secretWarnings().some(warning => /public development value/.test(warning)))
    assert.ok(secrets.secretWarnings().every(warning => !warning.includes(secrets.PUBLIC_DEV_SESSION_SECRET)))
    assert.equal(secrets.runnerTokenValid('wrong'), false)
    assert.equal(secrets.runnerTokenValid(`${process.env.RUNNER_SECRET}x`), false)
    assert.equal(secrets.runnerTokenValid(process.env.RUNNER_SECRET), true)
  } finally {
    process.env.NODE_ENV = nodeEnv
  }
}))

test('runner settings expose saved Gitea clone credentials only to the runner', () => isolated(async fixture => {
  const settings = fixture.load('src', 'app', 'api', 'runner', 'settings', 'route.ts')
  assert.equal((await settings.GET(fixture.request('/api/runner/settings', undefined, undefined, {
    'x-runner-token': 'wrong',
  }))).status, 401)
  const response = await settings.GET(fixture.request('/api/runner/settings', undefined, undefined, {
    'x-runner-token': process.env.RUNNER_SECRET,
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.giteaUrl, 'http://gitea.test')
  assert.equal(body.giteaToken, 'synthetic-gitea-token')
}))

test('corrupt existing user storage fails explicitly instead of recreating bootstrap credentials', context => isolated(async fixture => {
  const users = fixture.load('src', 'lib', 'user-store.ts')
  users.seedDefaultAdmin()
  const filename = path.join(fixture.directory, 'data', 'users.json')
  fs.writeFileSync(filename, '{invalid')
  const errors = context.mock.method(console, 'error', () => {})
  assert.throws(() => users.seedDefaultAdmin(), SyntaxError)
  assert.equal(errors.mock.calls.length, 1)
  assert.equal(fs.readFileSync(filename, 'utf8'), '{invalid')
}))
