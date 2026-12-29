// Pure stage-dependency helpers shared by the server (gates), the UI (graph view) and tests.
// A stage list is a DAG when any stage declares `dependsOn` (YAML `needs`). Otherwise stages form
// an implicit chain: each stage depends on every stage before it (the original sequential behaviour).

export interface GraphStage {
  name: string
  dependsOn?: string[]
}

export function isDagStages(stages: readonly GraphStage[]): boolean {
  return stages.some(s => Array.isArray(s.dependsOn))
}

/** Indices of the stages `idx` directly waits for. Unknown dependency names map to -1 (never satisfied). */
export function directDependencyIndices(stages: readonly GraphStage[], idx: number): number[] {
  if (!isDagStages(stages)) return Array.from({ length: idx }, (_, i) => i)
  return (stages[idx]?.dependsOn ?? []).map(name => stages.findIndex(s => s.name === name))
}

/** Every stage `idx` transitively waits for. Contains -1 when a dependency is unknown. */
export function transitiveDependencyIndices(stages: readonly GraphStage[], idx: number): number[] {
  if (!isDagStages(stages)) return Array.from({ length: idx }, (_, i) => i)
  const seen = new Set<number>()
  const stack = [...directDependencyIndices(stages, idx)]
  while (stack.length) {
    const next = stack.pop()!
    if (seen.has(next)) continue
    seen.add(next)
    if (next >= 0 && next !== idx) stack.push(...directDependencyIndices(stages, next))
  }
  return Array.from(seen).sort((a, b) => a - b)
}

/** Duplicate names, unknown dependencies, self-dependencies and cycles. Empty when the graph is valid. */
export function stageGraphProblems(stages: readonly GraphStage[]): string[] {
  const problems: string[] = []
  const names = new Set<string>()
  for (const s of stages) {
    if (names.has(s.name)) problems.push(`Duplicate stage name "${s.name}".`)
    names.add(s.name)
  }
  for (const s of stages) {
    for (const dep of s.dependsOn ?? []) {
      if (dep === s.name) problems.push(`Stage "${s.name}" cannot depend on itself.`)
      else if (!names.has(dep)) problems.push(`Stage "${s.name}" needs unknown stage "${dep}".`)
    }
  }
  const cycle = findCycle(stages)
  if (cycle) problems.push(`Stage dependencies form a cycle: ${cycle.join(' -> ')}.`)
  return problems
}

/** One dependency cycle as a list of stage names (first name repeated at the end), or null. */
export function findCycle(stages: readonly GraphStage[]): string[] | null {
  const deps = new Map(stages.map(s => [s.name, (s.dependsOn ?? []).filter(d => d !== s.name)]))
  const state = new Map<string, 1 | 2>()
  const path: string[] = []
  const visit = (name: string): string[] | null => {
    state.set(name, 1)
    path.push(name)
    for (const dep of deps.get(name) ?? []) {
      if (!deps.has(dep)) continue
      if (state.get(dep) === 1) return [...path.slice(path.indexOf(dep)), dep]
      if (!state.has(dep)) {
        const found = visit(dep)
        if (found) return found
      }
    }
    path.pop()
    state.set(name, 2)
    return null
  }
  for (const s of stages) {
    if (!state.has(s.name)) {
      const found = visit(s.name)
      if (found) return found
    }
  }
  return null
}

/** Column index per stage for a left-to-right graph: 0 for roots, 1 + max(dependency depth) otherwise. */
export function stageDepths(stages: readonly GraphStage[]): number[] {
  if (!isDagStages(stages)) return stages.map((_, i) => i)
  const memo = new Map<number, number>()
  const depth = (idx: number, guard: Set<number>): number => {
    if (memo.has(idx)) return memo.get(idx)!
    if (guard.has(idx)) return 0
    guard.add(idx)
    const deps = directDependencyIndices(stages, idx).filter(d => d >= 0)
    const value = deps.length ? 1 + Math.max(...deps.map(d => depth(d, guard))) : 0
    guard.delete(idx)
    memo.set(idx, value)
    return value
  }
  return stages.map((_, i) => depth(i, new Set()))
}
