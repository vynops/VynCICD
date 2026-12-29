import { NextRequest, NextResponse } from 'next/server'
import { getSettings } from '@/lib/settings-store'
import { sessionSecret } from '@/lib/server-secrets'
import { recordAuditBestEffort } from '@/lib/audit-store'
import {
  OIDC_FLOW_COOKIE, OidcError, authorizationUrl, discover, flowCookieOptions, newFlow, oidcSettingsProblem, sealFlow,
} from '@/lib/oidc'

function loginError(req: NextRequest, publicUrl: string, code: string): NextResponse {
  return NextResponse.redirect(new URL(`/login?error=${code}`, publicUrl || req.url))
}

// GET /api/auth/oidc/login — starts the OpenID Connect authorization-code flow (PKCE + state + nonce).
export async function GET(req: NextRequest) {
  const settings = getSettings()
  if (!settings.oidcEnabled) return loginError(req, settings.publicUrl, 'sso_disabled')
  if (oidcSettingsProblem(settings)) return loginError(req, settings.publicUrl, 'sso_misconfigured')
  try {
    const discovery = await discover(settings.oidcIssuerUrl)
    const flow = newFlow(req.nextUrl.searchParams.get('returnTo'))
    const res = NextResponse.redirect(authorizationUrl(discovery, settings, flow))
    res.cookies.set(OIDC_FLOW_COOKIE, await sealFlow(flow, sessionSecret()), flowCookieOptions(settings.publicUrl))
    return res
  } catch (error) {
    const code = error instanceof OidcError ? error.code : 'sso_failed'
    console.error('[oidc] sign-in start failed:', error instanceof Error ? error.message : 'unknown error')
    recordAuditBestEffort('unknown', 'auth.login', 'failed', `method=oidc;reason=${code}`, req)
    return loginError(req, settings.publicUrl, code)
  }
}
