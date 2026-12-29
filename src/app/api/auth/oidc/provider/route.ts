import { NextResponse } from 'next/server'
import { getSettings } from '@/lib/settings-store'

// GET /api/auth/oidc/provider — public: whether the login page shows a single sign-on button.
export async function GET() {
  const s = getSettings()
  return NextResponse.json({
    enabled: s.oidcEnabled,
    displayName: s.oidcDisplayName || 'SSO',
    passwordLoginAllowed: !s.oidcEnabled || s.oidcAllowPasswordLogin,
  }, { headers: { 'Cache-Control': 'no-store' } })
}
