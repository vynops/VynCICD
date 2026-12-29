import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { executeSecurityScans } from '../src/agent/security-scan.mjs'

const settings = { trivyEnabled: true, secretScanEnabled: true, blockOnCriticalCves: true, sbomEnabled: false }

function fakeTrivy(workDir, { vulns = [], fail = false } = {}) {
  const calls = []
  const runCommand = async (_cmd, args) => {
    calls.push(args)
    if (fail) return { exitCode: 2, durationMs: 1 }
    const out = args[args.indexOf('--output') + 1].replace('/workspace/', '')
    const isImage = args.includes('image')
    writeFileSync(path.join(workDir, out), JSON.stringify({
      Results: [{ Target: 't', Vulnerabilities: isImage ? vulns : [], Secrets: [] }],
    }))
    return { exitCode: 0, durationMs: 1 }
  }
  return { calls, runCommand }
}

async function scan(opts) {
  const workDir = mkdtempSync(path.join(tmpdir(), 'scan-'))
  try {
    const trivy = fakeTrivy(workDir, opts)
    const result = await executeSecurityScans({
      run: { id: 'r1', repoFullName: 'o/r' }, stage: { name: 'scan', image: 'img:1' }, workDir, settings,
      env: {}, timeoutMs: 1000, runCommand: trivy.runCommand, reportScan: async () => {}, onLines: () => {},
    })
    return { result, calls: trivy.calls }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

const vuln = Severity => ({ VulnerabilityID: 'CVE-2024-1', PkgName: 'p', InstalledVersion: '1', Severity, Title: 't' })

test('critical/high findings are a non-retryable policy block with a clear error', async () => {
  const { result, calls } = await scan({ vulns: [vuln('HIGH'), vuln('CRITICAL'), vuln('LOW')] })
  assert.equal(result.exitCode, 1)
  assert.equal(result.policyBlocked, true)
  assert.match(result.error, /2 critical\/high findings/)
  for (const args of calls) {
    assert.ok(args.includes('--no-progress') && args.includes('--skip-version-check'))
    assert.ok(args.some(a => a.endsWith(':/root/.cache/trivy')), 'vuln DB cache volume is mounted')
  }
})

test('scanner errors stay retryable', async () => {
  const { result } = await scan({ fail: true })
  assert.equal(result.exitCode, 1)
  assert.equal(result.policyBlocked, false)
})
