import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getSettings } from '@/lib/settings-store'
import { respondToWebhook } from '@/lib/webhook-utils'
import { parseBitbucketWebhook } from '@/lib/trigger-filters'

function verifySignature(body: string, sigHeader: string | null, secret: string): boolean {
  if (!secret) return true
  if (!sigHeader) return false
  // Bitbucket Cloud sends x-hub-signature: sha256=...
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')
  const actual = sigHeader.replace(/^sha256=/, '')
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))
  } catch {
    return false
  }
}

const EVENTS = new Set(['repo:push', 'pullrequest:created', 'pullrequest:updated'])

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const sig = req.headers.get('x-hub-signature') ?? req.headers.get('x-hub-signature-256')
  const secret = getSettings().bitbucketWebhookSecret

  if (!verifySignature(rawBody, sig, secret)) {
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 })
  }

  const event = req.headers.get('x-event-key') ?? ''
  if (!EVENTS.has(event)) return NextResponse.json({ ok: true, skipped: 'not a push or pull request event' })

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 })
  }

  return respondToWebhook(parseBitbucketWebhook(event, payload), req)
}
