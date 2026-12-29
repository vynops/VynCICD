#!/usr/bin/env node
// Dependency-free HTTP load test for VynCICD. See ops/loadtest/README.md.
//
//   node ops/loadtest/loadtest.mjs --url https://cicd.example.com --concurrency 20 --duration 30 \
//        --cookie "vyncicd_session=..." [--target health,login,api] [--api-path /api/pipelines]
//        [--requests N] [--timeout 10000] [--insecure] [--json]

import http from 'node:http'
import https from 'node:https'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

export function parseArgs(argv, env = process.env) {
  const opts = {
    url: env.VYNCICD_URL || 'http://localhost:3050',
    concurrency: 10,
    duration: 15,
    requests: 0,
    timeout: 10_000,
    cookie: env.VYNCICD_LOADTEST_COOKIE || '',
    targets: null,
    apiPath: '/api/pipelines',
    insecure: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${arg} needs a value`)
      return v
    }
    switch (arg) {
      case '--url': opts.url = value(); break
      case '--concurrency': case '-c': opts.concurrency = positiveInt(arg, value()); break
      case '--duration': case '-d': opts.duration = positiveInt(arg, value()); break
      case '--requests': case '-n': opts.requests = positiveInt(arg, value()); break
      case '--timeout': opts.timeout = positiveInt(arg, value()); break
      case '--cookie': opts.cookie = value(); break
      case '--target': opts.targets = value().split(',').map(s => s.trim()).filter(Boolean); break
      case '--api-path': opts.apiPath = value(); break
      case '--insecure': opts.insecure = true; break
      case '--json': opts.json = true; break
      case '--help': case '-h': opts.help = true; break
      default: throw new Error(`Unknown option ${arg}`)
    }
  }
  opts.url = opts.url.replace(/\/+$/, '')
  if (!/^https?:\/\//.test(opts.url)) throw new Error('--url must start with http:// or https://')
  if (!opts.apiPath.startsWith('/')) throw new Error('--api-path must start with /')
  const known = ['health', 'login', 'api']
  opts.targets ??= opts.cookie ? known : ['health', 'login']
  for (const t of opts.targets) if (!known.includes(t)) throw new Error(`Unknown target ${t} (use ${known.join(', ')})`)
  if (opts.targets.includes('api') && !opts.cookie) throw new Error('The api target needs --cookie (or VYNCICD_LOADTEST_COOKIE)')
  return opts
}

function positiveInt(name, raw) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`)
  return n
}

export function buildTargets(opts) {
  const all = {
    health: { name: 'health', path: '/api/health', cookie: false },
    login: { name: 'login', path: '/login', cookie: false },
    api: { name: 'api', path: opts.apiPath, cookie: true },
  }
  return opts.targets.map(t => all[t])
}

/** Nearest-rank percentile of an ascending-sorted array. */
export function percentile(sorted, p) {
  if (!sorted.length) return null
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]
}

export function summarize(samples) {
  const ok = samples.filter(s => s.ok)
  const latencies = ok.map(s => s.ms).sort((a, b) => a - b)
  const errors = {}
  for (const s of samples) if (!s.ok) errors[s.error] = (errors[s.error] ?? 0) + 1
  const round = v => (v === null ? null : Math.round(v * 10) / 10)
  return {
    requests: samples.length,
    ok: ok.length,
    errors: samples.length - ok.length,
    errorBreakdown: errors,
    p50: round(percentile(latencies, 50)),
    p95: round(percentile(latencies, 95)),
    p99: round(percentile(latencies, 99)),
    max: round(latencies.length ? latencies[latencies.length - 1] : null),
  }
}

function request(opts, target, agents) {
  const url = new URL(opts.url + target.path)
  const lib = url.protocol === 'https:' ? https : http
  const headers = { 'User-Agent': 'vyncicd-loadtest', Accept: target.name === 'login' ? 'text/html' : 'application/json' }
  if (target.cookie) headers.Cookie = opts.cookie
  const started = performance.now()
  return new Promise(resolve => {
    const done = (ok, error, status) => resolve({ target: target.name, ok, error, status, ms: performance.now() - started })
    const req = lib.request(url, {
      method: 'GET', headers, agent: url.protocol === 'https:' ? agents.https : agents.http, timeout: opts.timeout,
    }, res => {
      res.on('data', () => {})
      res.on('end', () => {
        // Redirects mean "not logged in" for the API and are errors there; the login page must return 200.
        const ok = res.statusCode >= 200 && res.statusCode < 300
        done(ok, ok ? undefined : `HTTP ${res.statusCode}`, res.statusCode)
      })
      res.on('error', e => done(false, e.code || e.message))
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })))
    req.on('error', e => done(false, e.code || e.message))
    req.end()
  })
}

export async function runLoadTest(opts, { send = request, now = () => performance.now() } = {}) {
  const targets = buildTargets(opts)
  const agents = {
    http: new http.Agent({ keepAlive: true, maxSockets: opts.concurrency }),
    https: new https.Agent({ keepAlive: true, maxSockets: opts.concurrency, rejectUnauthorized: !opts.insecure }),
  }
  const samples = []
  const started = now()
  const deadline = started + opts.duration * 1000
  let issued = 0
  const more = () => (opts.requests ? issued < opts.requests : now() < deadline)
  async function worker() {
    while (more()) {
      const target = targets[issued++ % targets.length]
      samples.push(await send(opts, target, agents))
    }
  }
  try {
    await Promise.all(Array.from({ length: opts.concurrency }, worker))
  } finally {
    agents.http.destroy()
    agents.https.destroy()
  }
  const elapsed = (now() - started) / 1000
  const byTarget = {}
  for (const t of targets) byTarget[t.name] = summarize(samples.filter(s => s.target === t.name))
  return { url: opts.url, concurrency: opts.concurrency, seconds: Math.round(elapsed * 10) / 10, rps: elapsed > 0 ? Math.round((samples.length / elapsed) * 10) / 10 : 0, total: summarize(samples), targets: byTarget }
}

export function formatReport(report) {
  const rows = [['target', 'requests', 'errors', 'p50 ms', 'p95 ms', 'p99 ms', 'max ms']]
  const row = (name, s) => [name, s.requests, s.errors, s.p50 ?? '-', s.p95 ?? '-', s.p99 ?? '-', s.max ?? '-'].map(String)
  for (const [name, s] of Object.entries(report.targets)) rows.push(row(name, s))
  rows.push(row('total', report.total))
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  const lines = rows.map(r => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  '))
  const errors = Object.entries(report.total.errorBreakdown).map(([e, n]) => `  ${e}: ${n}`)
  return [
    `${report.url}  concurrency=${report.concurrency}  ${report.seconds}s  ${report.rps} req/s`,
    ...lines,
    ...(errors.length ? ['errors:', ...errors] : []),
  ].join('\n')
}

const USAGE = `Usage: node ops/loadtest/loadtest.mjs [--url URL] [--concurrency N] [--duration SECONDS | --requests N]
       [--cookie "vyncicd_session=..."] [--target health,login,api] [--api-path /api/pipelines]
       [--timeout MS] [--insecure] [--json]`

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`)
    process.exit(2)
  }
  if (opts.help) { console.log(USAGE); return }
  const report = await runLoadTest(opts)
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exitCode = report.total.errors > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
