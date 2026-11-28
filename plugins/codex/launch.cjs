const { existsSync } = require('node:fs')
const { delim, dirname, isAbsolute, join } = require('node:path')
const { pathToFileURL } = require('node:url')

// Each plugin has a separate install directory. Locate the same installed companion from either host.
function companion() {
  const configured = process.env.AGENT_HUB_COMPANION
  if (configured) return isAbsolute(configured) && existsSync(configured) ? configured : null
  try {
    const local = join(dirname(require.resolve('dsh-agent-hub/package.json')), 'bin', 'agent-hub-companion.js')
    if (existsSync(local)) return local
  } catch {}
  const prefixes = [process.env.npm_config_prefix || '', dirname(process.execPath), ...String(process.env.PATH || '').split(delim)]
  if (process.env.APPDATA) prefixes.push(join(process.env.APPDATA, 'npm'))
  const suffix = join('node_modules', 'dsh-agent-hub', 'bin', 'agent-hub-companion.js')
  for (const prefix of prefixes.filter(isAbsolute)) {
    for (const candidate of [join(prefix, suffix), join(prefix, 'lib', suffix), join(prefix, '..', 'lib', suffix)]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

const entry = companion()
if (entry) import(pathToFileURL(entry).href).then(({ run }) => run(process.argv.slice(2))).catch(() => {
  console.error('Agent Hub: unable to load the installed companion.')
  process.exitCode = 1
})
else {
  console.error('Agent Hub: install the dsh-agent-hub npm package globally or set AGENT_HUB_COMPANION to its bin/agent-hub-companion.js.')
  process.exitCode = 1
}
