const DEFAULT_GITEA_URL = 'http://localhost:10080'

/**
 * Resolve the Gitea clone URL for a run. Saved settings win over the
 * GITEA_URL / GITEA_TOKEN environment fallbacks. `redact` strips the token
 * from text (e.g. git error output) before it is logged.
 */
export function giteaCloneSource(settings, env, repoFullName) {
  const baseUrl = (settings?.giteaUrl || env.GITEA_URL || DEFAULT_GITEA_URL).replace(/\/+$/, '')
  const token = settings?.giteaToken || env.GITEA_TOKEN || ''
  const url = token
    ? baseUrl.replace('://', `://oauth2:${encodeURIComponent(token)}@`) + `/${repoFullName}.git`
    : `${baseUrl}/${repoFullName}.git`
  const redact = text => {
    if (!token) return String(text)
    return String(text).split(encodeURIComponent(token)).join('***').split(token).join('***')
  }
  // Token-free URL for the checkout's stored remote, so build commands cannot read the token from .git/config.
  return { url, publicUrl: `${baseUrl}/${repoFullName}.git`, redact }
}
