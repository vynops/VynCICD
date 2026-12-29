// Artifacts, cache and JUnit reports for `executor: kubernetes` stages. The build pod's workspace is not
// on the runner, so inputs (dependency artifacts, cache hits) are staged in a local directory and copied
// into the pod before the command starts, and declared outputs are copied back into a local directory
// afterwards. The runner then uploads/saves from that directory exactly as for host stages.

import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { hashFilesPatterns, matchFileList, restoreCache, restoreStageArtifacts } from './workspace-files.mjs'

/** Workspace paths to copy out of the pod. Untrusted (fork) runs never write the cache, so skip its paths. */
export function k8sOutputPatterns(stage, run) {
  const patterns = [...(stage.artifacts?.paths ?? [])]
  if (stage.reports?.junit) patterns.push(stage.reports.junit)
  if (stage.cache?.key && stage.cache.paths?.length && run?.untrusted !== true) patterns.push(...stage.cache.paths)
  return Array.from(new Set(patterns))
}

/**
 * Run a Kubernetes stage, wiring files mode when it needs inputs or produces outputs.
 * `execute(extra)` calls executeK8sStage with `extra` (files) merged in.
 * Returns { result, filesDir, cacheState, cleanup() } — filesDir holds the collected outputs (or null).
 */
export async function runK8sStageWithFiles({ run, stage, deps = [], api, cacheDir, tmpDir, env = {}, onLines, maxBytes, execute }) {
  const wantCache = Boolean(stage.cache?.key && stage.cache.paths?.length)
  const outputs = k8sOutputPatterns(stage, run)
  if (!deps.length && !wantCache && !outputs.length) {
    return { result: await execute({}), filesDir: null, cacheState: null, cleanup: () => {} }
  }
  const root = path.join(tmpDir, `k8s-${randomUUID()}`)
  const inDir = path.join(root, 'in')
  const keyDir = path.join(root, 'key')
  const outDir = path.join(root, 'out')
  // Build code in a fork's pod controls what is copied back; links in it could reach runner-host files.
  const noLinks = run?.untrusted === true
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  let cacheState = null

  const files = {
    tmpDir: root,
    inputs: deps.length > 0 || wantCache,
    async prepare(pod) {
      mkdirSync(inDir, { recursive: true })
      if (deps.length) onLines(await restoreStageArtifacts(api, { run, stageNames: deps, workDir: inDir, tmpDir: root }))
      if (wantCache) {
        try {
          // hashFiles() inputs live in the cloned repository inside the pod.
          const patterns = hashFilesPatterns(stage.cache.key)
          if (patterns.length) await pod.pull(matchFileList(await pod.list(), patterns), keyDir, maxBytes, { noLinks })
          mkdirSync(keyDir, { recursive: true })
          cacheState = await restoreCache({ cacheDir, run, stage, workDir: inDir, keyDir, env })
          onLines([cacheState.hit ? `[cache] restored ${cacheState.key}` : `[cache] miss for ${cacheState.key}`])
        } catch (err) {
          onLines([`[cache] restore failed: ${err.message}`])
        }
      }
      if (await pod.push(inDir)) onLines(['[k8s] stage inputs copied into the build pod'])
    },
    async collect(pod) {
      if (!outputs.length) return
      const wanted = matchFileList(await pod.list(), outputs)
      if (!wanted.length) return
      await pod.pull(wanted, outDir, maxBytes, { noLinks })
      onLines([`[k8s] collected ${wanted.length} output path(s) from the build pod`])
    },
  }

  try {
    const result = await execute({ files })
    mkdirSync(outDir, { recursive: true })
    return { result, filesDir: outDir, cacheState, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}
