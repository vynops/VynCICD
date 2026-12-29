import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getSettings } from '@/lib/settings-store'
import { respondToWebhook } from '@/lib/webhook-utils'
import { parseGitlabWebhook } from '@/lib/trigger-filters'

function tokenMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export async function POST(req: NextRequest) {
  const tokenHeader = req.headers.get('x-gitlab-token') ?? ''
  const secret = getSettings().gitlabWebhookSecret

  // GitLab uses a plain shared secret (not HMAC) — compare in constant time
  if (secret && !tokenMatches(tokenHeader, secret)) {
    return NextResponse.json({ error: 'invalid token' }, { status: 401 })
  }

  const event = req.headers.get('x-gitlab-event') ?? ''
  if (event !== 'Push Hook' && event !== 'Tag Push Hook' && event !== 'Merge Request Hook') {
    return NextResponse.json({ ok: true, skipped: 'not a push or merge request event' })
  }

  let payload: Record<string, unknown>
  try {
    payload = await req.json() as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  return respondToWebhook(parseGitlabWebhook(event, payload), req)
}
