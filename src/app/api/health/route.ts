import { NextResponse } from 'next/server'
import { docStoreStatus } from '@/lib/doc-store'

export const dynamic = 'force-dynamic'

export function GET() {
  const storage = docStoreStatus()
  return NextResponse.json({
    status: 'ok', product: 'vyncicd', commit: process.env.VYNCICD_RELEASE_COMMIT || process.env.VYNCICD_BUILD_COMMIT || null,
    storage: { backend: storage.backend, pendingWrites: storage.pendingWrites, healthy: !storage.lastError },
  }, { headers: { 'Cache-Control': 'no-store' } })
}
