import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

export function GET() {
  return NextResponse.json({
    status: 'ok', product: 'vyncicd', commit: process.env.VYNCICD_RELEASE_COMMIT ?? null,
  }, { headers: { 'Cache-Control': 'no-store' } })
}
