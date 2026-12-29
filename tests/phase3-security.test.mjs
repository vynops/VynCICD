import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { test, after } from 'node:test'

// Fixes from the Phase 3 internal security review: template ownership, link-free copy-back for
// untrusted runs, and JUnit reports that must not follow symlinks out of the workspace.

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vyncicd-p3sec-'))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))

function loadTs(relativePath) {
  const filename = path.join(root, relativePath)
  const compiled = new Module(filename)
  compiled.filename = filename
  compiled.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = compiled.require.bind(compiled)
  compiled.require = name => name.startsWith('@/') ? loadTs(`src/${name.slice(2)}.ts`) : originalRequire(name)
  compiled._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
  return compiled.exports
}

const access = loadTs('src/lib/access.ts')
const wsFiles = await import(pathToFileURL(path.join(root, 'src', 'agent', 'workspace-files.mjs')).href)

const teams = [
  { id: 'team-a', name: 'A', members: ['ua', 'a@x.io'] },
  { id: 'team-b', name: 'B', members: ['ub', 'b@x.io'] },
]
const editorA = { id: 'ua', email: 'a@x.io', role: 'editor' }
const editorB = { id: 'ub', email: 'b@x.io', role: 'editor' }
const loner = { id: 'uz', email: 'z@x.io', role: 'editor' }

test('only admins, owner-team members or the creator of an unowned template can publish or deprecate it', () => {
  const owned = { name: 'node-build', ownerTeams: ['team-b'], createdById: 'ub' }
  assert.equal(access.templateEditProblem({ id: 'root', email: 'r@x.io', role: 'admin' }, owned, teams), null)
  assert.equal(access.templateEditProblem(editorB, owned, teams), null)
  assert.match(access.templateEditProblem(editorA, owned, teams), /owned by B/)
  assert.match(access.templateEditProblem({ ...editorB, role: 'viewer' }, owned, teams), /read-only/)
  const unowned = { name: 'shared', createdById: 'uz' }
  assert.equal(access.templateEditProblem(loner, unowned, teams), null)
  assert.match(access.templateEditProblem(editorA, unowned, teams), /no owner team/)
  // Templates from before ownership existed are admin-only.
  assert.match(access.templateEditProblem(loner, { name: 'legacy' }, teams), /no owner team/)
})

test('new template owner teams default to the editor\'s teams and cannot name foreign teams', () => {
  assert.deepEqual(access.newTemplateOwnerTeams(editorA, undefined, teams), { ok: true, ownerTeams: ['team-a'] })
  assert.deepEqual(access.newTemplateOwnerTeams(loner, undefined, teams), { ok: true, ownerTeams: [] })
  assert.equal(access.newTemplateOwnerTeams(editorA, ['team-b'], teams).ok, false)
  assert.equal(access.newTemplateOwnerTeams(editorA, ['nope'], teams).ok, false)
  assert.deepEqual(access.newTemplateOwnerTeams({ id: 'r', email: 'r@x.io', role: 'admin' }, ['team-b'], teams), { ok: true, ownerTeams: ['team-b'] })
})

function trySymlink(target, link) {
  try { fs.symlinkSync(target, link); return true } catch { return false }
}

test('untrusted extraction refuses archives containing links', async t => {
  const src = path.join(scratch, 'src')
  fs.mkdirSync(src, { recursive: true })
  if (!trySymlink(os.homedir(), path.join(src, 'dist'))) return t.skip('symlinks not permitted on this host')
  fs.writeFileSync(path.join(src, 'ok.txt'), 'ok')
  const archive = path.join(scratch, 'links.tgz')
  execFileSync('tar', ['-czf', archive, '-C', src, 'dist', 'ok.txt'])
  const untrustedDir = path.join(scratch, 'untrusted')
  fs.mkdirSync(untrustedDir)
  await assert.rejects(wsFiles.extractTarball(archive, untrustedDir, { noLinks: true }), /links/)
  assert.equal(fs.existsSync(path.join(untrustedDir, 'ok.txt')), false)
  const trustedDir = path.join(scratch, 'trusted')
  fs.mkdirSync(trustedDir)
  await wsFiles.extractTarball(archive, trustedDir)
  assert.equal(fs.readFileSync(path.join(trustedDir, 'ok.txt'), 'utf8'), 'ok')
})

test('JUnit upload skips report paths that are symlinks to files outside the workspace', async t => {
  const secret = path.join(scratch, 'runner-secret.txt')
  fs.writeFileSync(secret, 'kubeconfig')
  const workDir = path.join(scratch, 'ws')
  fs.mkdirSync(workDir, { recursive: true })
  if (!trySymlink(secret, path.join(workDir, 'report.xml'))) return t.skip('symlinks not permitted on this host')
  const calls = []
  const api = async (url, init) => { calls.push(url); return new Response('{}', { status: 200 }) }
  const lines = await wsFiles.uploadJunitReports(api, { run: { id: 'r1' }, stage: { name: 'test', reports: { junit: 'report.xml' } }, workDir })
  assert.equal(calls.length, 0)
  assert.match(lines[0], /no JUnit files matched/)
})
