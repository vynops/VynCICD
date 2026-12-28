const REPOSITORY = 'vynops/VynCICD'
const API = `https://api.github.com/repos/${REPOSITORY}`
const COMMIT = /^[a-f0-9]{40}$/i
const TAG = /^[a-z0-9._-]{1,128}$/i

export interface InstalledBuild {
  commit: string | null
  date: string | null
  describe: string | null
  dirty: boolean | null
}

export interface LatestRelease {
  tag: string
  name: string | null
  publishedAt: string | null
  url: string | null
}

export type ReleaseStatus =
  | { status: 'current'; release: LatestRelease }
  | { status: 'available'; release: LatestRelease; commitsBehind: number; files: string[] }
  | { status: 'newer'; release: LatestRelease; commitsAhead: number }
  | { status: 'unknown'; release?: LatestRelease; message: string }
  | { status: 'failed'; message: string }

export function installedBuild(): InstalledBuild {
  const commit = process.env.VYNCICD_RELEASE_COMMIT || process.env.VYNCICD_BUILD_COMMIT || ''
  return {
    commit: COMMIT.test(commit) ? commit.toLowerCase() : null,
    date: process.env.VYNCICD_BUILD_DATE || null,
    describe: process.env.VYNCICD_BUILD_DESCRIBE || null,
    dirty: process.env.VYNCICD_BUILD_DIRTY === 'true' ? true : process.env.VYNCICD_BUILD_DIRTY === 'false' ? false : null,
  }
}

class GitHubError extends Error {
  constructor(public status: number) { super(`GitHub request failed (HTTP ${status})`) }
}

async function getJson<T>(path: string): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'VynCICD', 'X-GitHub-Api-Version': '2022-11-28' }
  const token = process.env.VYNCICD_GITHUB_TOKEN
  if (token && /^[\w-]{20,255}$/.test(token)) headers.Authorization = `Bearer ${token}`
  const response = await fetch(`${API}${path}`, { headers, cache: 'no-store', signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new GitHubError(response.status)
  return response.json() as Promise<T>
}

function failed(error: unknown, what: string): ReleaseStatus {
  const status = error instanceof GitHubError ? error.status : null
  const hint = status === 403 || status === 429 ? ' GitHub may be rate limiting this server; set VYNCICD_GITHUB_TOKEN or retry later.' : ''
  return { status: 'failed', message: `${what} failed${status ? ` (HTTP ${status})` : ''}.${hint}` }
}

export async function checkLatestRelease(commit: string | null): Promise<ReleaseStatus> {
  type Raw = { tag_name?: unknown; name?: unknown; published_at?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown }
  let raw: Raw
  try {
    raw = await getJson<Raw>('/releases/latest')
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return { status: 'failed', message: 'No published release was found on GitHub.' }
    return failed(error, 'GitHub release check')
  }
  if (raw.draft !== false || raw.prerelease !== false || typeof raw.tag_name !== 'string' || !TAG.test(raw.tag_name)) {
    return { status: 'failed', message: 'GitHub returned an invalid latest release.' }
  }
  const release: LatestRelease = {
    tag: raw.tag_name,
    name: typeof raw.name === 'string' ? raw.name : null,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    url: typeof raw.html_url === 'string' ? raw.html_url : null,
  }
  if (!commit) return { status: 'unknown', release, message: 'The installed commit is unknown, so it cannot be compared with the release.' }

  type Compare = { status?: string; ahead_by?: number; behind_by?: number; files?: { filename?: unknown }[] }
  let comparison: Compare
  try {
    comparison = await getJson<Compare>(`/compare/${commit}...${encodeURIComponent(release.tag)}?per_page=100`)
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      return { status: 'unknown', release, message: 'The installed commit is not in the published GitHub history.' }
    }
    return failed(error, 'GitHub comparison')
  }
  switch (comparison.status) {
    case 'identical': return { status: 'current', release }
    case 'ahead': return {
      status: 'available', release, commitsBehind: Number(comparison.ahead_by) || 0,
      files: (comparison.files ?? []).map(file => file.filename).filter((name): name is string => typeof name === 'string'),
    }
    case 'behind': return { status: 'newer', release, commitsAhead: Number(comparison.behind_by) || 0 }
    case 'diverged': return { status: 'unknown', release, message: 'The installed build diverges from the latest release.' }
    default: return { status: 'failed', message: 'GitHub returned an unexpected comparison status.' }
  }
}
