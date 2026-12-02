export interface ReleaseInfo {
  version: string
  commit: string
  publishedAt: string
}

export interface UpdateDiff {
  added: string[]
  changed: string[]
  deleted: string[]
  conflicts: string[]
  blocked: string[]
}

export interface AuditEvent {
  id: string
  at: string
  actor: string
  action: string
  result: string
  detail: string
  ip?: string
  actorName?: string
}

export interface UpdaterStatus {
  enabled: boolean
  installed: ReleaseInfo | null
  baselineError: string | null
  check: null | {
    status: 'failed' | 'known'
    checkedAt: string
    error: string | null
    latest?: ReleaseInfo
    diff?: UpdateDiff
    eligible?: boolean
  }
  verification: null | { id: string; at: number; version: string; commit: string; confirmation: string }
  job: null | { id: string; status: string; stage: string; error: string | null; version: string; approvedAt: number }
  worker: string
  audit: AuditEvent[]
}
