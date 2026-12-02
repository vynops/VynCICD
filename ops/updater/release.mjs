import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPackage, canonical } from './protocol.mjs'

export function packageRelease(args) {
  const [root, output, version, commit, statementFile] = args
  if (!root || !output || !version || !commit || !statementFile || !process.env.VYNCICD_RELEASE_KEY_FILE) {
    throw new Error('Usage: release.mjs ROOT OUTPUT VERSION COMMIT COMPATIBILITY_STATEMENT_FILE; set VYNCICD_RELEASE_KEY_FILE')
  }
  const bundle = createPackage(path.resolve(root), {
    version, commit, publishedAt: new Date().toISOString(),
    dataCompatibility: { confirmed: true, migrations: false, statement: fs.readFileSync(statementFile, 'utf8').trim() },
  }, fs.readFileSync(process.env.VYNCICD_RELEASE_KEY_FILE, 'utf8'))
  if (!bundle.manifest.dataCompatibility.statement) throw new Error('Publisher compatibility statement is required')
  fs.writeFileSync(output, canonical(bundle), { flag: 'wx', mode: 0o600 })
  fs.writeFileSync(`${output}.manifest.json`, JSON.stringify({
    manifest: bundle.manifest, signature: bundle.signature,
  }, null, 2), { flag: 'wx', mode: 0o600 })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { packageRelease(process.argv.slice(2)) } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
