import { NextRequest, NextResponse } from 'next/server'
import { requireRole, hasRole } from '@/lib/auth'
import { checkLatestRelease, installedBuild, type ReleaseStatus } from '@/lib/release-check'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CACHE_MS = 10 * 60_000
let cached: { commit: string; at: number; update: ReleaseStatus } | null = null

export async function GET(req: NextRequest) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const installed = installedBuild()
  const key = installed.commit ?? ''
  const refresh = req.nextUrl.searchParams.get('refresh') === '1' && hasRole(auth, 'admin')
  if (!refresh && cached && cached.commit === key && Date.now() - cached.at < CACHE_MS) {
    return NextResponse.json({ installed, update: cached.update, checkedAt: new Date(cached.at).toISOString() }, { headers: { 'Cache-Control': 'no-store' } })
  }
  let update: ReleaseStatus
  try {
    update = await checkLatestRelease(installed.commit)
  } catch (error) {
    console.error('[release-check]', error)
    update = { status: 'failed', message: 'Unable to check GitHub for a release.' }
  }
  const at = Date.now()
  if (update.status !== 'failed') cached = { commit: key, at, update }
  return NextResponse.json({ installed, update, checkedAt: new Date(at).toISOString() }, { headers: { 'Cache-Control': 'no-store' } })
}
