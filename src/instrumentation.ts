export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    // Storage must be ready before anything below (or any request) reads data.
    const { startDocStore } = await import('./lib/doc-store')
    await startDocStore()
    const { secretWarnings } = await import('./lib/server-secrets')
    for (const warning of secretWarnings()) console.warn(`[security] ${warning}`)
    const { startIncidentWorker } = await import('./lib/incident-worker')
    startIncidentWorker()
    const { startScheduler } = await import('./lib/scheduler')
    startScheduler()
    const { startArtifactPruner } = await import('./lib/artifact-store')
    startArtifactPruner()
    const { onRunStatusChange } = await import('./lib/data-store')
    const { getSettings } = await import('./lib/settings-store')
    const { publishCommitStatus } = await import('./lib/commit-status')
    onRunStatusChange(run => { void publishCommitStatus(run, getSettings()) })
    const { registerPipelineNotifications } = await import('./lib/pipeline-notifications')
    registerPipelineNotifications()
  }
}