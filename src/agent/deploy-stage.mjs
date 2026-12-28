import { writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Execute a deploy stage. The stage's environment selects the cluster (resolved by the
 * server at run time); the manifest itself decides the namespace, so no -n flag is forced.
 */
export async function executeDeployStage({ run, stage, workDir, env, timeoutMs, runCommand, onLines, resolveTarget, resolveTemplate }) {
  const environment = stage.environment ?? run.environment ?? ''
  let target
  try {
    target = await resolveTarget(environment)
  } catch (err) {
    target = { ok: false, reason: `could not resolve deploy target: ${err.message}` }
  }
  if (!target?.ok) {
    onLines([`[deploy] blocked: ${target?.reason ?? 'deploy target unavailable'}`])
    return { exitCode: 1, durationMs: 0 }
  }

  const rawManifest = stage.manifest ?? stage.run
  if (!rawManifest) {
    onLines(['[runner] no manifest or run command for deploy stage'])
    return { exitCode: 1, durationMs: 0 }
  }

  const deployEnv = {
    ...env,
    ...(target.variables ?? {}),
    DEPLOY_ENV: target.environment,
    DEPLOY_CLUSTER: target.cluster,
    DEPLOY_URL: target.url ?? '',
    KUBECONFIG: target.kubeconfigPath,
  }
  const manifestPath = path.join(workDir, `${stage.name}.yaml`)
  writeFileSync(manifestPath, resolveTemplate(rawManifest, deployEnv), 'utf8')
  onLines([`[kubectl] environment=${target.environment} cluster=${target.cluster} (namespace from manifest)`])
  return runCommand(
    'kubectl',
    ['--kubeconfig', target.kubeconfigPath, ...(target.context ? ['--context', target.context] : []), 'apply', '-f', manifestPath],
    { cwd: workDir, env: deployEnv },
    onLines,
    timeoutMs,
  )
}
