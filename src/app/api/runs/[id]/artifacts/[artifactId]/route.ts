import fs from 'fs'
import { Readable } from 'stream'
import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { artifactFilePath, findArtifact } from '@/lib/artifact-store'
import { recordAuditBestEffort } from '@/lib/audit-store'

// GET /api/runs/[id]/artifacts/[artifactId] — download one artifact
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string; artifactId: string }> }) {
  const auth = await requireRole(req, 'viewer')
  if (auth instanceof NextResponse) return auth
  const { id, artifactId } = await params
  const record = findArtifact(id, artifactId)
  const file = record ? artifactFilePath(record) : null
  if (!record || !file || !fs.existsSync(file)) return NextResponse.json({ error: 'Artifact not found.' }, { status: 404 })
  const extension = record.kind === 'junit' ? '' : '.tar.gz'
  const filename = `${record.stage}-${record.name}${record.name.endsWith(extension) ? '' : extension}`.replace(/[^A-Za-z0-9._-]/g, '_')
  recordAuditBestEffort(auth.id, 'artifact.download', 'succeeded', `run=${id};artifact=${artifactId}`, req)
  const stream = Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>
  return new NextResponse(stream, {
    headers: {
      'Content-Type': record.kind === 'junit' ? 'application/xml' : 'application/gzip',
      'Content-Length': String(record.size),
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  })
}
