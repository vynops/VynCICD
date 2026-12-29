import { NextRequest, NextResponse } from 'next/server'
import { getSettings } from '@/lib/settings-store'
import { sessionSecret } from '@/lib/server-secrets'
import { createSession, sessionCookieName } from '@/lib/auth'
import { recordAuditBestEffort } from '@/lib/audit-store'
import {
  OIDC_FLOW_COOKIE, OidcError, discover, exchangeCode, extractIdentity, fetchUserinfo, oidcSettingsProblem, openFlow,
  remoteJwks, verifyIdToken,
} from '@/lib/oidc'
import { applyOidcIdentity } from '@/lib/oidc-login'

// GET /api/auth/oidc/callback — the identity provider redirects here with ?code&state.
export async function GET(req: NextRequest) {
  const settings = getSettings()
  const base = settings.publicUrl || req.url
  const params = req.nextUrl.searchParams
  const fail = (code: string, actor = 'unknown') => {
    recordAuditBestEffort(actor, 'auth.login', code === 'account_inactive' ? 'denied' : 'failed', `method=oidc;reason=${code}`, req)
    const res = NextResponse.redirect(new URL(`/login?error=${code}`, base))
    res.cookies.set(OIDC_FLOW_COOKIE, '', { path: '/api/auth/oidc', maxAge: 0 })
    return res
  }

  if (!settings.oidcEnabled) return fail('sso_disabled')
  if (oidcSettingsProblem(settings)) return fail('sso_misconfigured')
  const flow = await openFlow(req.cookies.get(OIDC_FLOW_COOKIE)?.value, sessionSecret())
  if (!flow || !params.get('state') || params.get('state') !== flow.state) return fail('invalid_state')
  if (params.get('error')) return fail('idp_error')
  const code = params.get('code')
  if (!code) return fail('idp_error')

  try {
    const discovery = await discover(settings.oidcIssuerUrl)
    const tokens = await exchangeCode(discovery, settings, code, flow.verifier)
    const claims = await verifyIdToken(tokens.id_token, {
      issuer: discovery.issuer, clientId: settings.oidcClientId.trim(), nonce: flow.nonce, keys: remoteJwks(discovery.jwks_uri),
    })
    const groupsClaim = settings.oidcGroupsClaim.trim() || 'groups'
    const needsUserinfo = !claims.email || claims[groupsClaim] === undefined
    const userinfo = needsUserinfo && discovery.userinfo_endpoint && tokens.access_token
      ? await fetchUserinfo(discovery.userinfo_endpoint, tokens.access_token)
      : {}
    const identity = extractIdentity(claims as Record<string, unknown>, userinfo, groupsClaim)
    const result = applyOidcIdentity(identity, settings)
    if (!result.ok) return fail(result.reason, identity.email)

    const { user } = result
    const token = await createSession({
      id: user.id, email: user.email, name: user.name, role: user.role,
      mustChangePassword: user.mustChangePassword, sessionVersion: user.sessionVersion,
    })
    recordAuditBestEffort(user.id, 'auth.login', 'succeeded',
      `method=oidc${result.created ? ';provisioned=true' : ''}${result.linked ? ';linked=true' : ''};role=${user.role}`, req)
    const res = NextResponse.redirect(new URL(flow.returnTo, base))
    res.cookies.set(OIDC_FLOW_COOKIE, '', { path: '/api/auth/oidc', maxAge: 0 })
    res.cookies.set(sessionCookieName(), token, { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 7 * 86400 })
    return res
  } catch (error) {
    console.error('[oidc] sign-in failed:', error instanceof Error ? error.message : 'unknown error')
    return fail(error instanceof OidcError ? error.code : 'sso_failed')
  }
}
