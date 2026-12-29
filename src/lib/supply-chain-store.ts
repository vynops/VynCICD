import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'
import type { PipelineRun } from '@/lib/data-store'
import { imageDigest, imageRepository, type RecordReport, type SupplyChainRecord } from '@/lib/supply-chain'

const DATA_DIR = path.join(process.cwd(), 'data')
const FILE = path.join(DATA_DIR, 'supply-chain.json')
const MAX_RECORDS = 2000

export function loadSupplyChainRecords(): SupplyChainRecord[] {
  if (databaseEnabled()) return dbLoad<SupplyChainRecord[]>('supply-chain.json') ?? []
  if (!fs.existsSync(FILE)) return []
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) as SupplyChainRecord[] } catch (error) {
    console.error('[supply-chain] Unable to read supply-chain storage')
    throw error
  }
}

export function saveSupplyChainRecords(records: SupplyChainRecord[]): void {
  if (databaseEnabled()) { dbSave('supply-chain.json', records); return }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(records, null, 2), 'utf8')
}

/** Insert or replace the records of a run stage (one per image digest). */
export function upsertSupplyChainRecords(run: PipelineRun, stage: string, reports: RecordReport[]): SupplyChainRecord[] {
  const records = loadSupplyChainRecords()
  const now = new Date().toISOString()
  const saved: SupplyChainRecord[] = []
  for (const report of reports) {
    const digest = imageDigest(report.image)!
    const repository = imageRepository(report.image)
    const existing = records.find(r => r.runId === run.id && r.stage === stage && r.digest === digest && r.repository === repository)
    const record: SupplyChainRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      image: `${repository}@${digest}`,
      repository,
      digest,
      runId: run.id,
      stage,
      pipelineId: run.pipelineId,
      pipelineName: run.pipelineName,
      repoFullName: run.repoFullName,
      commit: run.commitSha ?? run.checkoutSha ?? run.commit,
      branch: run.branch,
      ...(report.sbom ? { sbom: report.sbom } : {}),
      signed: report.signed === true,
      ...(report.keyId ? { keyId: report.keyId } : {}),
      provenance: report.provenance === true,
      ...(report.provenanceArtifactId ? { provenanceArtifactId: report.provenanceArtifactId } : {}),
      createdAt: existing?.createdAt ?? now,
    }
    saved.push(record)
    if (existing) records.splice(records.indexOf(existing), 1)
    records.unshift(record)
  }
  saveSupplyChainRecords(records.slice(0, MAX_RECORDS))
  return saved
}
