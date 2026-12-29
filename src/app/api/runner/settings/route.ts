import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { getSettings } from '@/lib/settings-store'

export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const settings = getSettings()
  return NextResponse.json({
    trivyEnabled: settings.trivyEnabled,
    secretScanEnabled: settings.secretScanEnabled,
    sbomEnabled: settings.sbomEnabled,
    blockOnCriticalCves: settings.blockOnCriticalCves,
    defaultRetryCount: settings.defaultRetryCount,
    defaultTimeoutMinutes: settings.defaultTimeoutMinutes,
    buildConcurrency: settings.buildConcurrency,
    giteaUrl: settings.giteaUrl,
    giteaToken: settings.giteaToken,
  })
}
