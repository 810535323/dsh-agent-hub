import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const runtimeEntries = ['package.json', 'cordis.patch.yml', 'src', 'bin', 'assets', 'plugins']
let current

function hashEntry(hash, entry) {
  const path = join(root, entry)
  const stat = lstatSync(path)
  if (stat.isDirectory()) for (const name of readdirSync(path).sort()) hashEntry(hash, `${entry}/${name}`)
  else if (stat.isFile()) hash.update(entry + '\0').update(readFileSync(path)).update('\0')
}

export function buildInfo() {
  if (current) return current
  const hash = createHash('sha256')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  for (const entry of runtimeEntries) hashEntry(hash, entry)
  current = Object.freeze({ version: pkg.version, build: 'sha256:' + hash.digest('hex').slice(0, 16), commit: null })
  return current
}
