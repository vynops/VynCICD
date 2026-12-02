import { loadConfig } from '../../ops/updater/store.mjs'
import { publicStatus, checkRelease, approve } from '../../ops/updater/service.mjs'

export { loadConfig, publicStatus, checkRelease, approve }

export function updaterStatus() {
  if (!process.env.VYNCICD_UPDATER_CONFIG) {
    return {
      enabled: false, installed: null,
      baselineError: 'Unknown installed version: updater trust and signed baseline have not been configured.',
      check: null, verification: null, job: null, worker: 'unknown/offline', audit: [],
    }
  }
  return publicStatus(loadConfig())
}
