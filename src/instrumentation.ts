export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    // Background work that must run on exactly one instance (the leader when HA is enabled). Defined inside
    // the nodejs guard so these Node-only imports stay out of the edge instrumentation bundle.
    const startBackgroundWorkers = async () => {
      const { startIncidentWorker } = await import('./lib/incident-worker')
      startIncidentWorker()
      const { startScheduler } = await import('./lib/scheduler')
      startScheduler()
      const { startExternalRunPoller } = await import('./lib/external-run-refresh')
      startExternalRunPoller()
      const { startArtifactPruner } = await import('./lib/artifact-store')
      startArtifactPruner()
      const { onRunStatusChange } = await import('./lib/data-store')
      const { getSettings } = await import('./lib/settings-store')
      const { publishCommitStatus } = await import('./lib/commit-status')
      onRunStatusChange(run => { void publishCommitStatus(run, getSettings()) })
      const { registerPipelineNotifications } = await import('./lib/pipeline-notifications')
      registerPipelineNotifications()
    }
    const { secretWarnings } = await import('./lib/server-secrets')
    for (const warning of secretWarnings()) console.warn(`[security] ${warning}`)
    const { startDocStore } = await import('./lib/doc-store')
    const { haEnabled, startLeaderElection } = await import('./lib/ha-leader')
    if (haEnabled()) {
      // Standby until the leader lock is held: the server starts but answers 503 (see middleware), and
      // storage is hydrated fresh from PostgreSQL only after winning the election.
      void startLeaderElection(async () => {
        await startDocStore()
        await startBackgroundWorkers()
      }).catch(error => {
        console.error('[ha] Leader election could not start:', error)
        process.exit(1)
      })
      return
    }
    // Storage must be ready before anything below (or any request) reads data.
    await startDocStore()
    await startBackgroundWorkers()
  }
}