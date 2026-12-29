import { NextRequest, NextResponse } from 'next/server'
import { runnerTokenValid } from '@/lib/server-secrets'
import { loadEnvironments, loadRuns } from '@/lib/data-store'
import { earlierStagesClear, gateSatisfied } from '@/lib/approvals'
import { isDagStages } from '@/lib/stage-graph'
import { secretsForRun } from '@/lib/vault-store'
import { SIGNING_SECRET_NAMES } from '@/lib/supply-chain'

// GET /api/runner/vault?runId=...&stage=... — runner-only; decrypted variables for the stage it is executing.
// Released only while that stage is running, so a gated deploy stage gets its environment secrets after approval.
export async function GET(req: NextRequest) {
  if (!runnerTokenValid(req.headers.get('x-runner-token'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const runId = req.nextUrl.searchParams.get('runId')
  const stageName = req.nextUrl.searchParams.get('stage')
  const run = runId ? loadRuns().find(r => r.id === runId) : undefined
  if (!run) return NextResponse.json({ error: 'Run not found.' }, { status: 404 })
  const stageIdx = stageName ? run.stages.findIndex(s => s.name === stageName) : -1
  const stage = run.stages[stageIdx]
  if (!stage) return NextResponse.json({ error: 'Stage not found.' }, { status: 404 })
  const environments = loadEnvironments()
  // DAG runs can execute an independent branch while another branch waits for approval.
  const runActive = run.status === 'running' || (run.status === 'awaiting_approval' && isDagStages(run.stages))
  if (!runActive || stage.status !== 'running' || !gateSatisfied(stage, run.trigger, environments)
    || !earlierStagesClear(run, stageIdx, environments)) {
    return NextResponse.json({ error: 'Secrets are only released to a stage that is executing.' }, { status: 409 })
  }
  // Pull requests from forks run untrusted code: never release secrets to them.
  if (run.untrusted) return NextResponse.json({ variables: {} }, { headers: { 'Cache-Control': 'no-store' } })
  try {
    const secrets = secretsForRun({ pipelineId: run.pipelineId, stages: [stage] })
    const variables: Record<string, string> = { ...secrets.pipeline, ...(stage.environment ? secrets.environments[stage.environment] ?? {} : {}) }
    // Signing keys only go to a build stage that signs or attests (never to tests, scripts or deploys).
    if (!(stage.type === 'build' && (stage.sign || stage.provenance))) {
      for (const name of SIGNING_SECRET_NAMES) delete variables[name]
    }
    return NextResponse.json({ variables }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('[secrets] runner release failed', error instanceof Error ? error.message : 'unknown error')
    return NextResponse.json({ error: 'Secrets could not be decrypted.' }, { status: 500 })
  }
}
