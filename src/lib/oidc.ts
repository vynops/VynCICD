// OpenID Connect single sign-on: authorization-code flow with PKCE, state and nonce.
// Works with any standards-compliant IdP (Keycloak, Okta, Entra ID, Google, Dex, GitLab).
import crypto from 'crypto'
import { SignJWT, createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import type { AppSettings } from '@/lib/settings-store'
import type { User, UserRole } from '@/lib/user-store'

export type OidcSettings = Pick<AppSettings,
  'publicUrl' | 'oidcEnabled' | 'oidcDisplayName' | 'oidcIssuerUrl' | 'oidcClientId' | 'oidcClientSecret' | 'oidcScopes'
  | 'oidcGroupsClaim' | 'oidcAllowedDomains' | 'oidcAutoProvision' | 'oidcDefaultRole' | 'oidcRoleMapping'
  | 'oidcLinkByEmail' | 'oidcAllowPasswordLogin'>

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export const OIDC_FLOW_COOKIE = 'vyncicd_oidc'
export const OIDC_CALLBACK_PATH = '/api/auth/oidc/callback'
const FLOW_AUDIENCE = 'vyncicd-oidc-flow'
const FLOW_TTL_SECONDS = 600
const ROLES: UserRole[] = ['viewer', 'editor', 'admin']
const ROLE_RANK: Record<UserRole, number> = { viewer: 0, editor: 1, admin: 2 }
const ASYMMETRIC_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']

export class OidcError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

const trimSlash = (url: string) => url.trim().replace(/\/+$/, '')

export function oidcRedirectUri(publicUrl: string): string {
  return `${trimSlash(publicUrl)}${OIDC_CALLBACK_PATH}`
}

function isLocalHost(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
}

function webUrl(value: string): URL | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url)) ? url : null
  } catch { return null }
}

// ─── Settings validation ─────────────────────────────────────────────────────

export interface RoleRule { group: string; role: UserRole }

export function parseRoleMapping(text: string): { rules: RoleRule[] } | { error: string } {
  const rules: RoleRule[] = []
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.lastIndexOf('=')
    const group = eq > 0 ? line.slice(0, eq).trim() : ''
    const role = eq > 0 ? line.slice(eq + 1).trim().toLowerCase() : ''
    if (!group || !ROLES.includes(role as UserRole)) {
      return { error: `Role mapping line ${i + 1} must look like "group=viewer|editor|admin".` }
    }
    rules.push({ group, role: role as UserRole })
  }
  return { rules }
}

/** Why the SSO settings cannot be saved, or null. Checks completeness only when SSO is enabled. */
export function oidcSettingsProblem(input: OidcSettings): string | null {
  // Tolerate partially-populated settings objects (older stores / tests) by applying defaults.
  const s: OidcSettings = {
    ...input,
    oidcDefaultRole: input.oidcDefaultRole ?? 'viewer',
    oidcRoleMapping: input.oidcRoleMapping ?? '',
    oidcIssuerUrl: input.oidcIssuerUrl ?? '',
    oidcDisplayName: input.oidcDisplayName ?? '',
    oidcClientId: input.oidcClientId ?? '',
    oidcScopes: input.oidcScopes ?? 'openid profile email',
    publicUrl: input.publicUrl ?? '',
  }
  if (!ROLES.includes(s.oidcDefaultRole as UserRole)) return 'SSO default role must be viewer, editor or admin.'
  const mapping = parseRoleMapping(s.oidcRoleMapping)
  if ('error' in mapping) return mapping.error
  if (s.oidcIssuerUrl.trim() && !webUrl(s.oidcIssuerUrl)) return 'SSO issuer URL must be an https:// URL.'
  if (s.oidcDisplayName.length > 60) return 'SSO display name must be at most 60 characters.'
  if (!s.oidcEnabled) return null
  if (!s.oidcIssuerUrl.trim()) return 'Set the SSO issuer URL before enabling single sign-on.'
  if (!s.oidcClientId.trim()) return 'Set the SSO client ID before enabling single sign-on.'
  if (!webUrl(s.publicUrl)) return 'Set the VynCICD public URL (Settings → Git Commit Status) before enabling single sign-on; it forms the redirect URI.'
  if (!s.oidcScopes.split(/\s+/).includes('openid')) return 'SSO scopes must include "openid".'
  return null
}

// ─── Discovery and keys ──────────────────────────────────────────────────────

export interface OidcDiscovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  userinfo_endpoint?: string
  token_endpoint_auth_methods_supported?: string[]
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000
const discoveryCache = new Map<string, { at: number; value: OidcDiscovery }>()
const jwksCache = new Map<string, JWTVerifyGetKey>()

export async function discover(issuerUrl: string, fetchImpl: FetchLike = fetch): Promise<OidcDiscovery> {
  const issuer = trimSlash(issuerUrl)
  const cached = discoveryCache.get(issuer)
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.value
  let doc: Record<string, unknown>
  try {
    const res = await fetchImpl(`${issuer}/.well-known/openid-configuration`, {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    doc = await res.json() as Record<string, unknown>
  } catch (error) {
    throw new OidcError('discovery_failed', `OpenID discovery failed for ${issuer}: ${error instanceof Error ? error.message : 'unknown error'}`)
  }
  if (typeof doc.issuer !== 'string' || trimSlash(doc.issuer) !== issuer) {
    throw new OidcError('discovery_failed', 'The discovery document issuer does not match the configured issuer URL.')
  }
  for (const key of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (typeof doc[key] !== 'string' || !webUrl(doc[key] as string)) {
      throw new OidcError('discovery_failed', `The discovery document has no valid ${key}.`)
    }
  }
  const value: OidcDiscovery = {
    issuer: doc.issuer as string,
    authorization_endpoint: doc.authorization_endpoint as string,
    token_endpoint: doc.token_endpoint as string,
    jwks_uri: doc.jwks_uri as string,
    ...(typeof doc.userinfo_endpoint === 'string' && webUrl(doc.userinfo_endpoint) ? { userinfo_endpoint: doc.userinfo_endpoint } : {}),
    ...(Array.isArray(doc.token_endpoint_auth_methods_supported)
      ? { token_endpoint_auth_methods_supported: (doc.token_endpoint_auth_methods_supported as unknown[]).filter((m): m is string => typeof m === 'string') }
      : {}),
  }
  discoveryCache.set(issuer, { at: Date.now(), value })
  return value
}

export function remoteJwks(jwksUri: string): JWTVerifyGetKey {
  let jwks = jwksCache.get(jwksUri)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: 10_000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 })
    jwksCache.set(jwksUri, jwks)
  }
  return jwks
}

// ─── Flow state (state, nonce, PKCE verifier) ────────────────────────────────

export interface FlowState { state: string; nonce: string; verifier: string; returnTo: string }

const random = () => crypto.randomBytes(32).toString('base64url')

export function safeReturnTo(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.startsWith('/api/')) return '/'
  return value.slice(0, 500)
}

export function newFlow(returnTo?: string | null): FlowState {
  return { state: random(), nonce: random(), verifier: random(), returnTo: safeReturnTo(returnTo) }
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url')
}

export async function sealFlow(flow: FlowState, secret: string): Promise<string> {
  return new SignJWT({ ...flow })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(FLOW_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${FLOW_TTL_SECONDS}s`)
    .sign(new TextEncoder().encode(secret))
}

export async function openFlow(token: string | undefined, secret: string): Promise<FlowState | null> {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { audience: FLOW_AUDIENCE, algorithms: ['HS256'] })
    const { state, nonce, verifier, returnTo } = payload as Record<string, unknown>
    if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string' || typeof returnTo !== 'string') return null
    return { state, nonce, verifier, returnTo: safeReturnTo(returnTo) }
  } catch { return null }
}

export function flowCookieOptions(publicUrl: string) {
  return { httpOnly: true, sameSite: 'lax' as const, path: '/api/auth/oidc', maxAge: FLOW_TTL_SECONDS, secure: publicUrl.startsWith('https://') }
}

export function authorizationUrl(discovery: OidcDiscovery, s: OidcSettings, flow: FlowState): string {
  const url = new URL(discovery.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', s.oidcClientId.trim())
  url.searchParams.set('redirect_uri', oidcRedirectUri(s.publicUrl))
  url.searchParams.set('scope', s.oidcScopes.trim() || 'openid profile email')
  url.searchParams.set('state', flow.state)
  url.searchParams.set('nonce', flow.nonce)
  url.searchParams.set('code_challenge', pkceChallenge(flow.verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

// ─── Token exchange and validation ───────────────────────────────────────────

export interface TokenResponse { id_token: string; access_token?: string }

export async function exchangeCode(
  discovery: OidcDiscovery, s: OidcSettings, code: string, verifier: string, fetchImpl: FetchLike = fetch,
): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: oidcRedirectUri(s.publicUrl), code_verifier: verifier,
  })
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  const clientId = s.oidcClientId.trim()
  const methods = discovery.token_endpoint_auth_methods_supported
  if (!s.oidcClientSecret) form.set('client_id', clientId)
  else if (methods && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
    form.set('client_id', clientId)
    form.set('client_secret', s.oidcClientSecret)
  } else {
    const basic = `${encodeURIComponent(clientId)}:${encodeURIComponent(s.oidcClientSecret)}`
    headers.Authorization = `Basic ${Buffer.from(basic).toString('base64')}`
  }
  let res: Response
  try {
    res = await fetchImpl(discovery.token_endpoint, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new OidcError('token_exchange_failed', 'The identity provider token endpoint could not be reached.')
  }
  const body = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok || typeof body.id_token !== 'string') {
    const reason = typeof body.error === 'string' ? body.error.slice(0, 80) : `HTTP ${res.status}`
    throw new OidcError('token_exchange_failed', `The identity provider rejected the code exchange (${reason}).`)
  }
  return { id_token: body.id_token, ...(typeof body.access_token === 'string' ? { access_token: body.access_token } : {}) }
}

export async function verifyIdToken(
  idToken: string, opts: { issuer: string; clientId: string; nonce: string; keys: JWTVerifyGetKey },
): Promise<JWTPayload> {
  let payload: JWTPayload
  try {
    ({ payload } = await jwtVerify(idToken, opts.keys, {
      issuer: opts.issuer, audience: opts.clientId, algorithms: ASYMMETRIC_ALGS, clockTolerance: 60, requiredClaims: ['sub', 'exp', 'iat'],
    }))
  } catch (error) {
    throw new OidcError('invalid_id_token', `ID token validation failed: ${error instanceof Error ? error.message : 'unknown error'}`)
  }
  if (payload.nonce !== opts.nonce) throw new OidcError('invalid_id_token', 'ID token nonce does not match this sign-in.')
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== opts.clientId) {
    throw new OidcError('invalid_id_token', 'ID token authorized party does not match the client ID.')
  }
  return payload
}

export async function fetchUserinfo(endpoint: string, accessToken: string, fetchImpl: FetchLike = fetch): Promise<Record<string, unknown>> {
  try {
    const res = await fetchImpl(endpoint, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return {}
    const body = await res.json()
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  } catch { return {} }
}

// ─── Identity and account resolution ─────────────────────────────────────────

export interface OidcIdentity { sub: string; email: string; emailVerified: boolean | null; name: string; groups: string[] }

function claimAt(source: Record<string, unknown>, path: string): unknown {
  if (path in source) return source[path]
  // Nested claims such as Keycloak's "realm_access.roles".
  return path.split('.').reduce<unknown>((value, key) =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined, source)
}

function groupsFrom(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string')
  if (typeof value === 'string' && value) return value.split(',').map(g => g.trim()).filter(Boolean)
  return []
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function extractIdentity(claims: Record<string, unknown>, userinfo: Record<string, unknown>, groupsClaim: string): OidcIdentity {
  const sub = typeof claims.sub === 'string' ? claims.sub : ''
  if (!sub) throw new OidcError('missing_claims', 'The ID token has no subject.')
  if (userinfo.sub !== undefined && userinfo.sub !== sub) userinfo = {}
  const pick = (key: string) => (typeof claims[key] === 'string' && claims[key]) || (typeof userinfo[key] === 'string' && userinfo[key]) || ''
  let email = String(pick('email')).trim()
  let fromFallback = false
  if (!email) {
    const alt = String(pick('preferred_username') || pick('upn')).trim()
    if (EMAIL_RE.test(alt)) { email = alt; fromFallback = true }
  }
  if (!EMAIL_RE.test(email) || email.length > 254) throw new OidcError('missing_email', 'The identity provider did not return an email address (request the "email" scope).')
  const verified = claims.email_verified ?? userinfo.email_verified
  // email_verified describes the "email" claim only, never a username/UPN fallback.
  const emailVerified = fromFallback ? null : verified === true || verified === 'true' ? true : verified === false || verified === 'false' ? false : null
  const claim = groupsClaim.trim() || 'groups'
  const groups = Array.from(new Set([...groupsFrom(claimAt(claims, claim)), ...groupsFrom(claimAt(userinfo, claim))]))
  const name = String(pick('name') || [pick('given_name'), pick('family_name')].filter(Boolean).join(' ') || email.split('@')[0]).slice(0, 120)
  return { sub, email: email.toLowerCase(), emailVerified, name, groups }
}

export function emailDomainAllowed(email: string, allowedDomains: string): boolean {
  const domains = allowedDomains.split(/[,\s]+/).map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
  if (!domains.length) return true
  const domain = email.toLowerCase().split('@').pop() ?? ''
  return domains.includes(domain)
}

/** Role from the group mapping (highest wins, default role when no group matches), or null when no mapping is configured. */
export function mappedRole(groups: string[], mapping: string, defaultRole: string): UserRole | null {
  const parsed = parseRoleMapping(mapping)
  if ('error' in parsed || !parsed.rules.length) return null
  const fallback = ROLES.includes(defaultRole as UserRole) ? defaultRole as UserRole : 'viewer'
  const lower = new Set(groups.map(g => g.toLowerCase()))
  return parsed.rules
    .filter(r => lower.has(r.group.toLowerCase()))
    .reduce<UserRole>((best, r) => (ROLE_RANK[r.role] > ROLE_RANK[best] ? r.role : best), fallback)
}

export type AccountDecision =
  | { action: 'login'; user: User }
  | { action: 'link'; user: User }
  | { action: 'create' }
  | { action: 'deny'; reason: string; message: string }

export function resolveOidcAccount(
  identity: OidcIdentity, users: User[], opts: Pick<OidcSettings, 'oidcAutoProvision' | 'oidcLinkByEmail'>,
): AccountDecision {
  const bound = users.find(u => u.externalId === identity.sub && u.authProvider === 'oidc')
  if (bound) {
    return bound.active ? { action: 'login', user: bound } : { action: 'deny', reason: 'account_inactive', message: 'This account has been deactivated.' }
  }
  const byEmail = users.find(u => u.email.toLowerCase() === identity.email)
  if (byEmail) {
    if (byEmail.externalId && byEmail.externalId !== identity.sub) {
      return { action: 'deny', reason: 'identity_mismatch', message: 'This email is already bound to a different single sign-on identity.' }
    }
    if (!opts.oidcLinkByEmail) {
      return { action: 'deny', reason: 'local_account_exists', message: 'A password account with this email already exists. Ask an admin to enable account linking.' }
    }
    // Linking takes over an existing account, so it needs an email the provider has explicitly verified.
    if (identity.emailVerified !== true) return { action: 'deny', reason: 'email_unverified', message: 'Your identity provider has not confirmed your email address, so it cannot be linked to an existing account.' }
    if (!byEmail.active) return { action: 'deny', reason: 'account_inactive', message: 'This account has been deactivated.' }
    return { action: 'link', user: byEmail }
  }
  if (!opts.oidcAutoProvision) return { action: 'deny', reason: 'not_provisioned', message: 'No VynCICD account exists for you. Ask an admin to invite you.' }
  if (identity.emailVerified === false) return { action: 'deny', reason: 'email_unverified', message: 'Your email address is not verified at the identity provider.' }
  return { action: 'create' }
}

/** Whether password sign-in is allowed for this user under the SSO settings (admins always keep it as break-glass). */
export function passwordLoginAllowed(s: Pick<OidcSettings, 'oidcEnabled' | 'oidcAllowPasswordLogin'>, user: Pick<User, 'role'>): boolean {
  return !s.oidcEnabled || s.oidcAllowPasswordLogin || user.role === 'admin'
}
