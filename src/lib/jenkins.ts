import { getSettings } from '@/lib/settings-store'

export interface JenkinsBuildState {
  building: boolean
  result: string | null
  number?: number
  url?: string
  fullDisplayName?: string
}

function config() {
  const s = getSettings()
  if (!s.jenkinsUrl || !s.jenkinsUsername || !s.jenkinsApiToken) {
    throw new Error('Jenkins URL, username, and API token are required.')
  }
  return {
    baseUrl: s.jenkinsUrl.replace(/\/$/, ''),
    auth: `Basic ${Buffer.from(`${s.jenkinsUsername}:${s.jenkinsApiToken}`).toString('base64')}`,
  }
}

// Jenkins returns absolute URLs built from its own "Jenkins URL" setting, which may
// not be reachable from this server. Always call the configured base URL instead,
// keeping only the path, so credentials are never sent to another host.
function toConfiguredOrigin(url: string, baseUrl: string) {
  const target = new URL(url)
  return `${new URL(baseUrl).origin}${target.pathname}${target.search}`
}

async function request(path: string, init: RequestInit = {}) {
  const c = config()
  const headers = new Headers(init.headers)
  headers.set('Authorization', c.auth)
  headers.set('Accept', 'application/json')
  const target = path.startsWith('http://') || path.startsWith('https://')
    ? toConfiguredOrigin(path, c.baseUrl)
    : `${c.baseUrl}/${path.replace(/^\//, '')}`
  const requestInit: RequestInit = {
    ...init,
    headers,
    signal: AbortSignal.timeout(10000),
  }
  if (init.method && init.method !== 'GET') {
    const crumbResponse = await fetch(`${c.baseUrl}/crumbIssuer/api/json`, {
      headers: { Authorization: c.auth, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    })
    if (crumbResponse.ok) {
      const crumb = await crumbResponse.json() as { crumbRequestField?: string; crumb?: string }
      if (crumb.crumbRequestField && crumb.crumb) headers.set(crumb.crumbRequestField, crumb.crumb)
      const setCookie = crumbResponse.headers.get('set-cookie')
      if (setCookie) headers.set('Cookie', setCookie.split(';')[0])
    }
  }
  const response = await fetch(target, requestInit)
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim().replace(/\s+/g, ' ').slice(0, 240)
    throw new Error(`Jenkins returned HTTP ${response.status}${detail ? `: ${detail}` : '.'}`)
  }
  return response
}

export async function testJenkinsConnection() {
  const response = await request('/api/json')
  const data = await response.json() as { displayName?: string; version?: string }
  return {
    displayName: data.displayName ?? 'Jenkins',
    version: response.headers.get('x-jenkins') ?? data.version ?? 'reachable',
  }
}

function jobPath(job: string) {
  return job.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/')
}

export interface JenkinsJobInfo {
  url: string
  definition: 'inline' | 'scm' | 'unknown'
  scmUrl?: string
  scmBranch?: string
  scriptPath?: string
}

function xmlValue(xml: string, tag: string) {
  const raw = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]
  return raw?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim() || undefined
}

/** Job browser URL (Jenkins' own public "Jenkins URL") and where its pipeline script comes from. */
export async function getJenkinsJob(job: string): Promise<JenkinsJobInfo> {
  const path = `/job/${jobPath(job)}`
  const data = await (await request(`${path}/api/json?tree=url`)).json() as { url?: string }
  if (!data.url) throw new Error('Jenkins did not return a job URL.')
  const xml = await (await request(`${path}/config.xml`)).text()
  const definitionClass = xml.match(/<definition class="([^"]+)"/)?.[1] ?? ''
  if (definitionClass.endsWith('.CpsFlowDefinition')) return { url: data.url, definition: 'inline' }
  if (definitionClass.endsWith('.CpsScmFlowDefinition')) {
    const definition = xml.slice(xml.indexOf('<definition'))
    return {
      url: data.url, definition: 'scm',
      scmUrl: xmlValue(definition, 'url'),
      scmBranch: xmlValue(definition.slice(definition.indexOf('<branches')), 'name'),
      scriptPath: xmlValue(definition, 'scriptPath'),
    }
  }
  return { url: data.url, definition: 'unknown' }
}

export async function triggerJenkinsJob(job: string, parameters: Record<string, string>) {
  const encodedJob = jobPath(job)
  const entries = Object.entries(parameters).filter(([, value]) => value !== '')
  const query = new URLSearchParams(entries)
  const endpoint = entries.length > 0
    ? `/job/${encodedJob}/buildWithParameters?${query.toString()}`
    : `/job/${encodedJob}/build`
  const response = await request(endpoint, { method: 'POST' })
  const queueUrl = response.headers.get('location')
  if (!queueUrl) throw new Error('Jenkins did not return a queue URL.')
  return { queueUrl }
}

export async function getJenkinsQueue(queueUrl: string) {
  const response = await request(`${queueUrl.replace(/\/$/, '')}/api/json`)
  return await response.json() as { cancelled?: boolean; why?: string; executable?: { number: number; url: string } }
}

export async function getJenkinsBuild(buildUrl: string): Promise<JenkinsBuildState> {
  const response = await request(`${buildUrl.replace(/\/$/, '')}/api/json`)
  return await response.json() as JenkinsBuildState
}

export async function getJenkinsConsole(buildUrl: string) {
  const c = config()
  const response = await fetch(`${toConfiguredOrigin(buildUrl, c.baseUrl).replace(/\/$/, '')}/consoleText`, {
    headers: { Authorization: c.auth },
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error(`Jenkins returned HTTP ${response.status}.`)
  return response.text()
}