import fs from 'fs'
import { Readable } from 'stream'
import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadRuns, updateRun } from '@/lib/data-store'
import {
  ARTIFACT_NAME_RE, ArtifactTooLargeError, ArtifactUploadError, appendArtifactChunk, artifactFilePath, finalizeArtifact,
  findArtifact, listArtifacts, parseJunitXml,
} from '@/lib/artifact-store'

const JUNIT_MAX_BYTES = 20 * 1024 * 1024

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

// POST /api/runner/artifacts — chunked upload from the runner, accepted only while the stage is running.
//   ?runId=&stage=&uploadId=&offset=<bytes so far>                 body: next chunk (≤ 8 MB)
//   ?runId=&stage=&uploadId=&final=1&name=&kind=artifact|junit&size=&sha256=&expireDays=
export async function POST(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return unauthorized()
  const q = req.nextUrl.searchParams
  const runId = q.get('runId') ?? ''
  const stageName = q.get('stage') ?? ''
  const uploadId = q.get('uploadId') ?? ''
  const kind = q.get('kind') === 'junit' ? 'junit' : 'artifact'
  const run = loadRuns().find(r => r.id === runId)
  if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
  const stage = run.stages.find(s => s.name === stageName)
  if (!stage) return NextResponse.json({ error: 'Stage not found.' }, { status: 404 })
  if (stage.status !== 'running') {
    return NextResponse.json({ error: 'Artifacts can only be uploaded while the stage is running.' }, { status: 409 })
  }

  try {
    if (q.get('final') !== '1') {
      const offset = Number(q.get('offset') ?? '0')
      if (!Number.isSafeInteger(offset) || offset < 0) return NextResponse.json({ error: 'Invalid offset.' }, { status: 400 })
      const received = await appendArtifactChunk({ runId, uploadId, offset, body: req.body, ...(kind === 'junit' ? { maxBytes: JUNIT_MAX_BYTES } : {}) })
      return NextResponse.json({ ok: true, received })
    }

    const name = q.get('name') ?? ''
    const size = Number(q.get('size'))
    const sha256 = q.get('sha256') ?? ''
    const expireDays = q.get('expireDays') ? Number(q.get('expireDays')) : undefined
    if (!ARTIFACT_NAME_RE.test(name) || name === '.' || name === '..') return NextResponse.json({ error: 'Invalid artifact name.' }, { status: 400 })
    if (!Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
      return NextResponse.json({ error: 'size and sha256 are required.' }, { status: 400 })
    }
    const record = finalizeArtifact({ runId, uploadId, stage: stageName, name, kind, expireDays, size, sha256 })
    if (kind !== 'junit') return NextResponse.json({ ok: true, artifact: record }, { status: 201 })

    const docs = listArtifacts(runId)
      .filter(a => a.stage === stageName && a.kind === 'junit')
      .map(a => artifactFilePath(a))
      .filter((file): file is string => !!file && fs.existsSync(file))
      .map(file => fs.readFileSync(file, 'utf8'))
    const testReport = parseJunitXml(docs)
    const fresh = loadRuns().find(r => r.id === runId)
    if (fresh) updateRun(runId, { stages: fresh.stages.map(s => (s.name === stageName ? { ...s, testReport } : s)) })
    return NextResponse.json({ ok: true, artifact: record, testReport }, { status: 201 })
  } catch (error) {
    if (error instanceof ArtifactTooLargeError) return NextResponse.json({ error: error.message }, { status: 413 })
    if (error instanceof ArtifactUploadError) return NextResponse.json({ error: error.message }, { status: 400 })
    console.error('[artifacts] upload failed', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Artifact upload failed.' }, { status: 500 })
  }
}

// GET /api/runner/artifacts?runId= — list; &id= — download (used to restore earlier stages' outputs).
export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) return unauthorized()
  const runId = req.nextUrl.searchParams.get('runId') ?? ''
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ artifacts: listArtifacts(runId).map(({ file: _file, ...rest }) => { void _file; return rest }) })
  const record = findArtifact(runId, id)
  const file = record ? artifactFilePath(record) : null
  if (!record || !file || !fs.existsSync(file)) return NextResponse.json({ error: 'Artifact not found.' }, { status: 404 })
  const stream = Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array>
  return new NextResponse(stream, {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(record.size), 'Cache-Control': 'no-store' },
  })
}
