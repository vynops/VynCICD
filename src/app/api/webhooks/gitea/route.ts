import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getSettings } from '@/lib/settings-store'
import { respondToWebhook } from '@/lib/webhook-utils'
import { parseGiteaWebhook } from '@/lib/trigger-filters'

function verifySignature(body: string, sigHeader: string | null): boolean {
  const secret = getSettings().giteaWebhookSecret
  if (!sigHeader || !secret) return !secret
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')
  const actual = sigHeader.replace(/^sha256=/, '')
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
  } catch {
    return false
  }
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const sig = req.headers.get('x-gitea-signature') ?? req.headers.get('x-hub-signature-256')
  if (!verifySignature(rawBody, sig)) {
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 })
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  const event = req.headers.get('x-gitea-event') ?? req.headers.get('x-github-event') ?? 'push'
  if (event !== 'push' && event !== 'pull_request') return NextResponse.json({ ok: true, skipped: 'not a push or pull request event' })

  return respondToWebhook(parseGiteaWebhook(event, payload), req)
}
