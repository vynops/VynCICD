import { NextResponse } from 'next/server'
import { docStoreStatus } from '@/lib/doc-store'
import { haState, haSummary, haUnavailable } from '@/lib/ha-state'

export const dynamic = 'force-dynamic'

export function GET() {
  // The middleware already answers 503 for standby instances; this is a second line for direct calls.
  const ha = haState()
  const unavailable = haUnavailable(ha)
  if (unavailable) return NextResponse.json(unavailable, { status: 503, headers: { 'Cache-Control': 'no-store' } })
  const storage = docStoreStatus()
  return NextResponse.json({
    status: 'ok', product: 'vyncicd', commit: process.env.VYNCICD_RELEASE_COMMIT || process.env.VYNCICD_BUILD_COMMIT || null,
    storage: { backend: storage.backend, pendingWrites: storage.pendingWrites, healthy: !storage.lastError },
    ...(ha.role !== 'disabled' ? { ha: haSummary(ha) } : {}),
  }, { headers: { 'Cache-Control': 'no-store' } })
}
