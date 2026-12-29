import fs from 'fs'
import path from 'path'
import { databaseEnabled, dbLoad, dbSave } from '@/lib/doc-store'
import type { PolicyConfig } from '@/lib/policy'

const DATA_DIR = path.join(process.cwd(), 'data')
const FILE = path.join(DATA_DIR, 'policies.json')
const EMPTY: PolicyConfig = { environments: {} }

export function loadPolicyConfig(): PolicyConfig {
  if (databaseEnabled()) return dbLoad<PolicyConfig>('policies.json') ?? EMPTY
  if (!fs.existsSync(FILE)) return EMPTY
  try {
    const value = JSON.parse(fs.readFileSync(FILE, 'utf8')) as PolicyConfig
    return { ...value, environments: value.environments ?? {} }
  } catch (error) {
    // Fail closed: an unreadable policy file must not silently disable deploy policies.
    console.error('[policies] Unable to read policy storage')
    throw error
  }
}

export function savePolicyConfig(config: PolicyConfig): void {
  if (databaseEnabled()) { dbSave('policies.json', config); return }
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(config, null, 2), 'utf8')
}
