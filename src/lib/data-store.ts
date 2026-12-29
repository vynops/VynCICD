import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'

const DATA = path.join(process.cwd(), 'data')
const ensure = () => { if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true }) }

function load<T>(file: string, def: T): T {
  if (databaseEnabled()) return dbLoad<T>(file) ?? def
  ensure()
  const f = path.join(DATA, file)
  if (!fs.existsSync(f)) return def
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) as T } catch { return def }
}
function save(file: string, data: unknown) {
  if (databaseEnabled()) return dbSave(file, data)
  ensure()
  fs.writeFileSync(path.join(DATA, file), JSON.stringify(data, null, 2), 'utf8')
}

// ─── Repository ───────────────────────────────────────────────────────────────
export type GitProvider = 'github' | 'gitlab' | 'bitbucket' | 'gitea'
export interface Repository {
  id: string
  owner: string
  name: string
  fullName: string
  provider: GitProvider
  defaultBranch: string
  private: boolean
  language: string
  description: string
  connectedAt: string
  webhookActive: boolean
  cloneUrl?: string
  lastRunAt?: string
  lastRunStatus?: PipelineRunStatus
  _demo?: boolean
}

// ─── Pipeline ─────────────────────────────────────────────────────────────────
export type DeployTool = 'kubectl' | 'helm' | 'kustomize'

/** Deploy-stage definition beyond the inline manifest. `{{env}}` in paths/values resolves to the target environment name. */
export interface DeployStageFields {
  deployTool?: DeployTool           // default kubectl (inline manifest)
  chart?: string                    // helm: chart path in the repo, repo/chart, or oci:// reference
  chartVersion?: string             // helm: --version for repo/OCI charts
  release?: string                  // helm: release name
  namespace?: string                // helm: --namespace
  valuesFiles?: string[]            // helm: values files in the repo, e.g. values-{{env}}.yaml
  set?: Record<string, string>      // helm: --set key=value (values support ${VAR} substitution)
  helmTimeout?: string              // helm: --timeout, e.g. 5m
  overlay?: string                  // kustomize: overlay directory in the repo, e.g. k8s/overlays/{{env}}
  strategy?: DeployStrategy         // default rolling; blue-green/canary need deployTool kubectl
  blueGreen?: BlueGreenSpec
  canary?: CanarySpec
  analysis?: AnalysisSpec           // checks after rollout / before traffic switch / after each canary step
}

// ─── Progressive delivery ─────────────────────────────────────────────────────
export type DeployStrategy = 'rolling' | 'blue-green' | 'canary'
/** Durations accept seconds as a number or strings like "90s", "5m", "1h". */
export type DurationValue = number | string
export interface BlueGreenSpec {
  deployment?: string               // Deployment in the manifest (default: the only one)
  service?: string                  // Service whose selector is switched (default: the one selecting the Deployment's pods)
  scaleDownDelay?: DurationValue    // keep the previous color this long (watching the new one) before scaling it to 0; default 60s
}
export interface CanaryStep { weight: number; pause?: DurationValue }
export interface CanarySpec {
  deployment?: string
  service?: string
  steps: CanaryStep[]
  ingress?: string                  // NGINX ingress name: route by canary-weight annotation instead of replica ratio
}
export type AnalysisComparison = '<' | '<=' | '>' | '>=' | '=='
export interface AnalysisSpec {
  readinessTimeout?: DurationValue  // wait for rollout/pod readiness, default 5m
  maxRestarts?: number              // total container restarts tolerated in the analysed pods, default 1
  http?: { url: string; expectedStatus?: number; probes?: number; interval?: DurationValue; minSuccessRate?: number }
  prometheus?: { url: string; query: string; comparison: AnalysisComparison; threshold: number; allowNoData?: boolean }
}
export interface AnalysisCheckResult {
  phase: string                     // e.g. "rollout", "pre-switch", "step 1 (20%)", "bake"
  check: 'readiness' | 'restarts' | 'http' | 'prometheus'
  ok: boolean
  detail: string
  at: string
}
export interface ProgressiveStepRecord {
  index: number
  weight: number
  effectiveWeight?: number          // weight actually achieved by the replica ratio
  canaryReplicas?: number
  stableReplicas?: number
  status: 'passed' | 'failed'
  at: string
}
export interface ProgressiveRecord {
  strategy: DeployStrategy
  outcome: 'promoted' | 'rolled_back' | 'rollback_failed' | 'failed'   // failed: stopped without anything to roll back to
  reason?: string
  color?: string                    // blue-green: color now serving (or attempted)
  previousColor?: string
  totalSteps?: number
  steps?: ProgressiveStepRecord[]
  analysis: AnalysisCheckResult[]
}

export interface PipelineStage extends DeployStageFields {
  name: string
  type: 'run' | 'test' | 'build' | 'scan' | 'deploy' | 'notify' | 'manual'
  run?: string
  image?: string
  manifest?: string
  dependsOn?: string[]
  allowFailure?: boolean
  timeoutMinutes?: number
  retryCount?: number
  environment?: string    // deploy stages: the environment decides the cluster; the manifest decides the namespace
  clusterName?: string    // legacy per-stage override; ignored — deploy targets resolve through the environment
  condition?: string
  parallel?: boolean
  artifacts?: StageArtifactSpec
  cache?: StageCacheSpec
  reports?: StageReportSpec
  runsOn?: string[]       // runner labels this stage needs; folded into the run's runsOn
  executor?: StageExecutor
  uses?: string           // template reference (name@version or ^range); expanded at run creation
  with?: Record<string, string | number | boolean>  // template inputs for `uses`
}

/** Build-stage supply-chain options (see src/lib/supply-chain.ts). */
export interface SupplyChainStageFields {
  sbom?: boolean | 'spdx' | 'cyclonedx'   // generate an SBOM with syft per built image digest
  sign?: boolean                            // cosign sign by digest with the vault key COSIGN_KEY
  provenance?: boolean                      // attach a VynCICD SLSA v1 provenance attestation
  images?: string[]                         // image references the stage builds (default ${IMAGE})
}
export interface PipelineStage extends SupplyChainStageFields {}

export type StageExecutor = 'shell' | 'kubernetes'
export interface StageArtifactSpec { paths: string[]; expireDays?: number }
export interface StageCacheSpec { key: string; paths: string[] }
export interface StageReportSpec { junit?: string }

export interface TestReportSummary {
  tests: number
  passed: number
  failed: number
  skipped: number
  failures: { suite?: string; name: string; message?: string }[]
}

export interface Pipeline {
  executionMode?: 'native' | 'jenkinsfile' | 'argocd'
  id: string
  name: string
  repoId: string
  repoFullName: string
  branch: string            // trigger branch pattern e.g. 'main', '**'
  triggerOn: ('push' | 'pull_request' | 'tag' | 'schedule' | 'manual')[]
  schedule?: string         // cron expression
  stages: PipelineStage[]
  environments: string[]    // which environments this deploys to
  enabled: boolean
  createdAt: string
  updatedAt: string
  lastRunId?: string
  lastRunStatus?: PipelineRunStatus
  lastRunAt?: string
  jenkinsJob?: string
  jenkinsfilePath?: string
  jenkinsParameters?: Record<string, string>
  argoCdApplication?: string
  argoCdProject?: string
  definitionSource?: 'ui' | 'repo'   // native only: 'repo' reads stages from definitionPath at run creation
  definitionPath?: string            // default .vyncicd.yml
  runsOn?: string[]                  // runner labels required for every run of this pipeline
  executor?: StageExecutor           // default executor for stages that do not set one
  extends?: string                   // pipeline template (name@version) the UI-defined stages extend
  extendsWith?: Record<string, string | number | boolean>
  // Trigger filters (globs; "!pattern" negates). Absent = legacy `branch` matching.
  branches?: string[]
  branchesIgnore?: string[]
  paths?: string[]
  pathsIgnore?: string[]
  tags?: string[]
  pullRequestTargets?: string[]
  ownerTeams?: string[]     // team ids; when set only admins or editors in these teams may change/run the pipeline
  notifications?: PipelineNotifications
  _demo?: boolean
}

export type NotificationChannel = 'slack' | 'teams' | 'email'
export interface PipelineNotifications {
  onSuccess?: boolean
  onFailure?: boolean
  onFixed?: boolean
  onApprovalRequired?: boolean
  channels: NotificationChannel[]
  emails?: string[]
}

export interface PullRequestInfo {
  number: number
  url?: string
  title?: string
  targetBranch: string
  sourceRepo?: string
}

// ─── Pipeline Run ─────────────────────────────────────────────────────────────
export type PipelineRunStatus = 'pending' | 'running' | 'success' | 'failed' | 'cancelled' | 'skipped' | 'awaiting_approval'

export interface StageApproval {
  status: 'pending' | 'approved' | 'rejected'
  reason: string
  approvers: string[]   // explicit approver emails; empty means admins decide
  requestedAt: string
  decidedBy?: string
  decidedAt?: string
  comment?: string
}

export interface StageRun extends DeployStageFields {
  name: string
  type?: PipelineStage['type']
  run?: string
  image?: string
  manifest?: string
  environment?: string
  clusterName?: string
  allowFailure?: boolean
  status: PipelineRunStatus
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  exitCode?: number
  logs: string[]
  retries: number
  approval?: StageApproval
  timeoutMinutes?: number
  retryCount?: number
  dependsOn?: string[]    // present only on DAG runs; linear runs keep the implicit chain
  artifacts?: StageArtifactSpec
  cache?: StageCacheSpec
  reports?: StageReportSpec
  executor?: StageExecutor
  testReport?: TestReportSummary
}
export interface StageRun extends SupplyChainStageFields {}

export interface PipelineRun {
  id: string
  pipelineId: string
  pipelineName: string
  repoFullName: string
  branch: string
  commit: string
  commitSha?: string        // full commit SHA from the webhook; used for Git commit status reporting
  checkoutSha?: string      // SHA the runner pinned on first checkout when no webhook SHA exists
  commitMessage: string
  author: string
  authorEmail: string
  trigger: 'push' | 'pull_request' | 'tag' | 'schedule' | 'manual' | 'promotion' | 'rollback'
  status: PipelineRunStatus
  cloneUrl?: string
  provider?: GitProvider
  stages: StageRun[]
  startedAt: string
  finishedAt?: string
  durationMs?: number
  environment?: string
  error?: string
  executionMode?: 'native' | 'jenkinsfile' | 'argocd'
  jenkinsQueueUrl?: string
  jenkinsBuildNumber?: number
  jenkinsBuildUrl?: string
  argoCdApplication?: string
  argoCdSyncStatus?: string
  argoCdHealthStatus?: string
  argoCdUrl?: string
  aiTriage?: string
  promotion?: RunPromotion  // deploy-only run that redeploys a recorded image (promotion or rollback)
  definitionSource?: 'ui' | 'repo'
  definitionPath?: string
  runsOn?: string[]         // labels a runner must advertise to claim this run
  claimedBy?: string        // runner id that last claimed the run
  claimedAt?: string
  pullRequest?: PullRequestInfo
  untrusted?: boolean       // fork pull request: no vault secrets, no deploy stages
  templates?: string[]      // template versions (name@1.2.3) the stages were expanded from
  _demo?: boolean
}

export interface RunPromotion {
  kind: 'promotion' | 'rollback'
  sourceDeploymentId: string        // deployment whose image/definition is redeployed
  sourceEnvironment: string
  replacesDeploymentId?: string     // rollback: deployment marked rolled_back when the run succeeds
  images: string[]
  imageDigests: string[]            // pinned image references (repo@sha256:...)
  requestedBy: string
  reason?: string
}

// ─── Environment ─────────────────────────────────────────────────────────────
export type EnvType = 'development' | 'staging' | 'production' | 'preview' | 'custom'
export interface Environment {
  id: string
  name: string
  type: EnvType
  url?: string
  clusterName?: string     // name of a registered cluster (clusters.json) — the only deploy target this environment selects
  k8sNamespace?: string    // legacy; ignored — the deploy manifest decides the namespace
  protected: boolean
  requiresApproval: boolean
  approvers: string[]    // user emails
  approverTeams?: string[] // team ids whose members may approve gated deploys
  deployTeams?: string[]   // team ids whose members may manually run deploys here
  variables: Record<string, string>
  createdAt: string
  promotesTo?: string    // next environment in the promotion order (e.g. dev → staging → prod)
}
/** Verify-before-deploy settings: the runner runs cosign verify / verify-attestation before applying. */
export interface Environment {
  requireSignedImages?: boolean
  requireProvenance?: boolean
  cosignPublicKey?: string   // PEM public key; the environment vault secret COSIGN_PUBLIC_KEY is used when empty
}

// ─── Cluster ─────────────────────────────────────────────────────────────────
export interface ClusterCheck {
  ok: boolean
  checkedAt: string
  version?: string
  server?: string
  context?: string
  defaultNamespace?: string
  canDeploy: boolean
  clusterAdmin: boolean
  errors: string[]
}
export interface Cluster {
  id: string
  name: string
  kubeconfigPath: string   // path on the VynCICD server; the credential itself is never stored or returned
  context?: string
  lastCheck?: ClusterCheck
  createdAt: string
  updatedAt: string
}

// ─── Deployment ───────────────────────────────────────────────────────────────
export type DeployStatus = 'pending' | 'running' | 'healthy' | 'degraded' | 'failed' | 'rolled_back'
export interface Deployment {
  id: string
  runId: string
  pipelineName: string
  repoFullName: string
  environment: string
  version: string
  commit: string
  author: string
  status: DeployStatus
  healthGatePassed: boolean
  rolledBack: boolean
  rollbackReason?: string
  deployedAt: string
  finishedAt?: string
  durationMs?: number
  k8sNamespace?: string
  image?: string
  canaryPct?: number
  pipelineId?: string
  stage?: string
  deployTool?: DeployTool
  deploySource?: string                 // manifest:<stage> | chart reference | overlay path actually used
  images?: string[]                     // image references from the deployed workloads
  imageDigests?: string[]               // resolved digests (repo@sha256:...) — what promotion/rollback pin
  definition?: DeployDefinition         // snapshot of the deploy stage that produced this deployment
  origin?: 'deploy' | 'promotion' | 'rollback'
  promotedFrom?: string                 // source deployment id (promotion)
  rollbackOf?: string                   // deployment id this rollback replaced
  strategy?: DeployStrategy
  progressive?: ProgressiveRecord       // step progress, analysis results and outcome of a progressive/analysed deploy
  _demo?: boolean
}

export type DeployDefinition = DeployStageFields & { name: string; manifest?: string; run?: string; timeoutMinutes?: number }

// ─── Security Scan ───────────────────────────────────────────────────────────
export type VulnSeverity = 'critical' | 'high' | 'medium' | 'low' | 'informational'
export interface Vulnerability {
  id: string
  packageName: string
  installedVersion: string
  fixedVersion?: string
  severity: VulnSeverity
  cvss?: number
  description: string
  cveId?: string
}
export interface SecretFinding {
  id: string
  filePath: string
  ruleId: string
  title: string
  severity: VulnSeverity
  startLine?: number
}
export interface SecurityScan {
  id: string
  runId: string
  repoFullName: string
  image?: string
  scanType: 'container' | 'sast' | 'secret' | 'sbom' | 'dast'
  status: 'passed' | 'failed' | 'warning' | 'skipped' | 'error'
  vulnerabilities: Vulnerability[]
  secretsFound: number
  sbomArtifactUrl?: string
  scannedAt: string
  blockedBuild: boolean
  stageName?: string
  pipelineId?: string
  pipelineName?: string
  secretFindings?: SecretFinding[]
  error?: string
  _demo?: boolean
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────
export function loadRepos(): Repository[] { return load('repos.json', []) }
export function saveRepos(r: Repository[]) { save('repos.json', r) }
export function addRepo(data: Omit<Repository, 'id' | 'connectedAt'>): Repository {
  const repos = loadRepos()
  const repo: Repository = { ...data, id: crypto.randomUUID(), connectedAt: new Date().toISOString() }
  repos.push(repo)
  saveRepos(repos)
  return repo
}

export function loadPipelines(): Pipeline[] { return load('pipelines.json', []) }
export function savePipelines(p: Pipeline[]) { save('pipelines.json', p) }

export function loadRuns(): PipelineRun[] { return load('runs.json', []) }
export function saveRuns(r: PipelineRun[]) { save('runs.json', r) }
/** Number of runs kept (newest first); VYNCICD_RUN_RETENTION overrides the default of 500. */
export function runRetention(): number {
  const n = Number(process.env.VYNCICD_RUN_RETENTION)
  return Number.isSafeInteger(n) && n >= 50 ? n : 500
}
export function addRun(run: Omit<PipelineRun, 'id'>): PipelineRun {
  const runs = loadRuns()
  const r: PipelineRun = { ...run, id: crypto.randomUUID() }
  runs.unshift(r)
  saveRuns(runs.slice(0, runRetention()))
  emitRunStatus(r)
  return r
}

export function loadEnvironments(): Environment[] { return load('environments.json', []) }
export function saveEnvironments(e: Environment[]) { save('environments.json', e) }

export function loadClusters(): Cluster[] { return load('clusters.json', []) }
export function saveClusters(c: Cluster[]) { save('clusters.json', c) }

export function loadDeployments(): Deployment[] { return load('deployments.json', []) }
export function saveDeployments(d: Deployment[]) { save('deployments.json', d) }
export function addDeployment(data: Omit<Deployment, 'id'>): Deployment {
  const deployments = loadDeployments()
  const d: Deployment = { ...data, id: crypto.randomUUID() }
  deployments.unshift(d)
  saveDeployments(deployments.slice(0, 200))
  return d
}
export function updateDeployment(id: string, patch: Partial<Deployment>): Deployment | null {
  const deployments = loadDeployments()
  const idx = deployments.findIndex(d => d.id === id)
  if (idx === -1) return null
  deployments[idx] = { ...deployments[idx], ...patch, id }
  saveDeployments(deployments)
  return deployments[idx]
}

export function loadScans(): SecurityScan[] { return load('scans.json', []) }
export function saveScans(s: SecurityScan[]) { save('scans.json', s) }

// ─── Runners & artifacts (pipeline engine) ───────────────────────────────────
export interface RunnerInfo {
  id: string
  hostname: string
  labels: string[]
  version?: string
  capacity: number
  running: number
  lastSeen: string
  registeredAt: string
}
export function loadRunnerRecords(): RunnerInfo[] { return load('runners.json', []) }
export function saveRunnerRecords(r: RunnerInfo[]) { save('runners.json', r) }

export interface ArtifactRecord {
  id: string
  runId: string
  stage: string
  name: string
  kind: 'artifact' | 'junit'
  size: number
  sha256: string
  createdAt: string
  expiresAt: string
  /** Path relative to the artifact directory: `<runId>/<id>.bin`. */
  file: string
}
export function loadArtifactRecords(): ArtifactRecord[] { return load('artifacts.json', []) }
export function saveArtifactRecords(a: ArtifactRecord[]) { save('artifacts.json', a) }

// ─── Demo purge ───────────────────────────────────────────────────────────────
// Called automatically when the first real (non-demo) repo is connected.
// Strips all _demo: true records from every data file so the UI shows only
// real data from that point forward.
export function purgeDemo(): void {
  const repos = loadRepos().filter(r => !r._demo)
  saveRepos(repos)
  savePipelines(loadPipelines().filter(p => !p._demo))
  saveRuns(loadRuns().filter(r => !r._demo))
  saveDeployments(loadDeployments().filter(d => !d._demo))
  saveScans(loadScans().filter(s => !s._demo))
}

export function updateRun(id: string, patch: Partial<PipelineRun>): PipelineRun | null {
  const runs = loadRuns()
  const idx = runs.findIndex(r => r.id === id)
  if (idx === -1) return null
  const previousStatus = runs[idx].status
  runs[idx] = { ...runs[idx], ...patch }
  saveRuns(runs)
  if (runs[idx].status !== previousStatus) emitRunStatus(runs[idx])
  return runs[idx]
}

// ─── Run status listeners ─────────────────────────────────────────────────────
// Registry lives on globalThis so instrumentation and route bundles share it.
type RunStatusListener = (run: PipelineRun) => void
function runStatusListeners(): Set<RunStatusListener> {
  const g = globalThis as typeof globalThis & { __vyncicdRunStatusListeners?: Set<RunStatusListener> }
  return (g.__vyncicdRunStatusListeners ??= new Set())
}
export function onRunStatusChange(listener: RunStatusListener): () => void {
  runStatusListeners().add(listener)
  return () => { runStatusListeners().delete(listener) }
}
function emitRunStatus(run: PipelineRun) {
  for (const listener of runStatusListeners()) {
    try { listener(run) } catch (error) { console.error('[runs] status listener failed', error) }
  }
}

export function appendStageLog(runId: string, stageName: string, lines: string[]): boolean {
  const runs = loadRuns()
  const run = runs.find(r => r.id === runId)
  if (!run) return false
  const stage = run.stages.find(s => s.name === stageName)
  if (!stage) return false
  stage.logs.push(...lines)
  saveRuns(runs)
  return true
}
