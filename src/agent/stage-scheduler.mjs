// Pure scheduling helpers for the runner (unit-tested in tests/pipeline-engine.test.mjs).

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const DONE = new Set(['success', 'skipped'])

/** Labels from RUNNER_LABELS (comma list); `kubernetes` is implied when the pod executor is enabled. */
export function runnerLabels(raw, k8sEnabled = false) {
  const labels = String(raw ?? '').split(',').map(l => l.trim()).filter(l => LABEL_RE.test(l))
  if (k8sEnabled) labels.push('kubernetes')
  return Array.from(new Set(labels)).sort()
}

/** A run is a DAG when any stage carries a dependsOn list; otherwise stages form an implicit chain. */
export function isDagRun(run) {
  return (run.stages ?? []).some(s => Array.isArray(s.dependsOn))
}

/** Every stage `name` depends on, directly or transitively. */
export function transitiveDeps(run, name) {
  const byName = new Map(run.stages.map(s => [s.name, s]))
  const seen = new Set()
  const stack = [...(byName.get(name)?.dependsOn ?? [])]
  while (stack.length) {
    const dep = stack.pop()
    if (seen.has(dep) || !byName.has(dep)) continue
    seen.add(dep)
    stack.push(...(byName.get(dep).dependsOn ?? []))
  }
  return seen
}

/**
 * Stage names that can start now: not yet finished/started, not parked, all dependencies finished.
 * `state` maps stage name → current local status.
 */
export function readyStages(run, state, parked = new Set()) {
  return run.stages
    .filter(s => state.get(s.name) === 'pending' && !parked.has(s.name))
    .filter(s => (s.dependsOn ?? []).every(dep => DONE.has(state.get(dep))))
    .map(s => s.name)
}

/**
 * Earlier stages whose artifacts a stage needs but which ran in another runner session (e.g. before an
 * approval gate): all earlier stages for linear runs, transitive dependencies for DAG runs.
 */
export function stagesToRestore(run, stageName, executedHere = new Set(), { executedElsewhere = new Set() } = {}) {
  const idx = run.stages.findIndex(s => s.name === stageName)
  const candidates = isDagRun(run)
    ? Array.from(transitiveDeps(run, stageName))
    : run.stages.slice(0, Math.max(0, idx)).map(s => s.name)
  const status = new Map(run.stages.map(s => [s.name, s.status]))
  // executedElsewhere: stages that ran during this session but not in this workspace (Kubernetes pods).
  return candidates.filter(name => !executedHere.has(name) && (status.get(name) === 'success' || executedElsewhere.has(name)))
}
