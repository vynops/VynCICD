import type { NextConfig } from 'next'
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

// Installed version for Settings > About, stamped from Git at build time.
// Outside a Git checkout (e.g. a signed package install) it stays unknown.
function buildInfo() {
  const unknown = { commit: '', date: '', describe: '', dirty: '' }
  try {
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (realpathSync(git('rev-parse', '--show-toplevel')).toLowerCase() !== realpathSync(process.cwd()).toLowerCase()) return unknown
    const commit = git('rev-parse', '--verify', 'HEAD^{commit}')
    let describe = ''
    try { describe = git('describe', '--tags', '--match', 'v*', commit) } catch {}
    return {
      commit,
      date: git('show', '-s', '--format=%cI', commit),
      describe,
      dirty: git('status', '--porcelain', '--untracked-files=no') ? 'true' : 'false',
    }
  } catch {
    return unknown
  }
}

const build = buildInfo()

const nextConfig: NextConfig = {
  serverExternalPackages: ['nodemailer'],
  env: {
    VYNCICD_BUILD_COMMIT: build.commit,
    VYNCICD_BUILD_DATE: build.date,
    VYNCICD_BUILD_DESCRIBE: build.describe,
    VYNCICD_BUILD_DIRTY: build.dirty,
  },
}

export default nextConfig
