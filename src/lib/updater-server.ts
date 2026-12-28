import { loadConfig } from '../../ops/updater/store.mjs'
import { publicStatus, checkRelease, approve } from '../../ops/updater/service.mjs'

export { loadConfig, publicStatus, checkRelease, approve }

export function updaterStatus() {
  if (!process.env.VYNCICD_UPDATER_CONFIG) {
    return {
      enabled: false, installed: null,
      baselineError: 'Signed installation is not configured on this server (VYNCICD_UPDATER_CONFIG is not set). Version information above is read from GitHub; upgrade manually.',
      check: null, verification: null, job: null, worker: 'unknown/offline', audit: [],
    }
  }
  return publicStatus(loadConfig())
}
