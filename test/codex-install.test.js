import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { temp } from './helpers.js'

const root = join(import.meta.dirname, '..')
const codex = (process.env.PATH || '').split(delimiter)
  .map(path => join(path, 'codex.exe')).find(existsSync)

test('Windows installer migrates, reruns, and upgrades a Codex plugin from an offline release', {
  skip: process.platform !== 'win32' || !codex,
  timeout: 120000,
}, t => {
  const fixture = realpathSync.native(temp(t))
  const profile = join(fixture, 'codex-profile')
  const target = join(fixture, 'installed companion 管理')
  const appData = join(fixture, 'app-data')
  const packagePath = join(fixture, 'release package.tgz')
  const packageManager = join(fixture, 'npm-cli.js')
  const packageSource = join(fixture, 'package files')
  const npmShim = join(fixture, 'npm bin', 'codex.cmd')
  const native = join(dirname(npmShim), 'node_modules', '@openai', 'codex-win32-x64',
    'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe')
  const worker = join(fixture, '.dsh', 'agent-hub-desktop', 'codex')
  const log = join(fixture, 'companion-commands')
  mkdirSync(profile)
  mkdirSync(appData)
  mkdirSync(worker, { recursive: true })
  mkdirSync(dirname(native), { recursive: true })
  try { linkSync(codex, native) } catch { copyFileSync(codex, native) }
  writeFileSync(npmShim, '@exit /b 99\r\n')
  writeFileSync(join(worker, 'config.json'), 'existing-pairing')
  writeFileSync(packagePath, 'test package fixture')
  mkdirSync(join(packageSource, 'bin'), { recursive: true })
  cpSync(join(root, 'plugins'), join(packageSource, 'plugins'), { recursive: true })
  cpSync(join(root, 'package.json'), join(packageSource, 'package.json'))
  cpSync(join(root, 'cordis.patch.yml'), join(packageSource, 'cordis.patch.yml'))
  const rpcPath = join('src', 'adapters', 'desktop', 'codex-rpc.js')
  mkdirSync(dirname(join(packageSource, rpcPath)), { recursive: true })
  copyFileSync(join(root, rpcPath), join(packageSource, rpcPath))
  copyFileSync(join(root, 'src', 'util.js'), join(packageSource, 'src', 'util.js'))
  writeFileSync(join(packageSource, 'bin', 'agent-hub-companion.js'), `
import { appendFileSync } from 'node:fs'
export function run(args) {
  appendFileSync(process.env.INSTALL_COMMAND_LOG, JSON.stringify({ args, codex: process.env.AGENT_HUB_CODEX_BIN }) + '\\n')
  if (args[0] === 'refresh') {
    const reason = process.env.INSTALL_REFRESH_REASON || undefined
    const activation = reason ? 'restart-required' : 'active'
    console.log(JSON.stringify({ activation, reason, installed_build: 'sha256:abc123' }))
  }
  if (args[0] === 'status') console.log(JSON.stringify({ runtime: 'codex', paired: true }))
}
if (process.argv[1] === import.meta.filename) run(process.argv.slice(2))
`)
  writeFileSync(packageManager, `
const assert = require('node:assert/strict')
const { cpSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
assert.equal(args[0], 'install')
assert.ok(args.includes('--ignore-scripts'))
assert.equal(args.at(-1), process.env.INSTALL_PACKAGE)
cpSync(process.env.INSTALL_PACKAGE_SOURCE, join(args[args.indexOf('--prefix') + 1], 'node_modules', 'dsh-agent-hub'), { recursive: true })
`)
  const env = {
    ...process.env, USERPROFILE: fixture, APPDATA: appData, CODEX_HOME: profile, INSTALL_PACKAGE: packagePath,
    INSTALL_PACKAGE_SOURCE: packageSource, INSTALL_COMMAND_LOG: log,
  }
  delete env.OPENAI_API_KEY
  delete env.PSModulePath
  delete env.AGENT_HUB_COMPANION
  delete env.AGENT_HUB_CODEX_BIN
  const installer = join(root, 'scripts', 'install-codex.ps1')
  assert.ok(existsSync(installer), 'Windows installer entry point is required')
  const options = { cwd: fixture, env, encoding: 'utf8', windowsHide: true, timeout: 35000 }
  const install = (script = installer, packageArgs = ['-PackageManagerPath', packageManager, '-PackagePath', packagePath], uiArgs = ['-NoOpen'], reason = '') =>
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-NodePath', process.execPath, '-CodexPath', npmShim, '-InstallRoot', target, ...packageArgs, ...uiArgs],
    { ...options, env: { ...env, INSTALL_REFRESH_REASON: reason } })
  const denied = install()
  assert.equal(denied.error, undefined)
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr + denied.stdout, /codex login status/i)
  assert.equal(existsSync(target), false)

  const auth = JSON.stringify({ OPENAI_API_KEY: 'synthetic-installer-test-credential' })
  writeFileSync(join(profile, 'auth.json'), auth)
  const configPath = join(profile, 'config.toml')
  const pluginId = 'agent-hub-worker@agent-hub-local'
  const unrelated = '[mcp_servers.fixture]\ncommand = "example"\nenabled = false\n'
  const conflict = '[mcp_servers.agent-hub]\ncommand = "example"\nenabled = false\n'
  const checkRollbackFailure = () => {
    const failed = install()
    assert.equal(failed.error, undefined)
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr + failed.stdout, /\[codex-mcp\]/)
    assert.doesNotMatch(failed.stderr + failed.stdout, /\[codex-rollback\]/)
    assert.ok(readFileSync(configPath, 'utf8').includes(unrelated))
  }
  writeFileSync(configPath, unrelated + '\n' + conflict)
  checkRollbackFailure()
  assert.ok(!readFileSync(configPath, 'utf8').includes(pluginId), 'A failed first install must remove its plugin registration')

  const legacy = spawnSync(native, ['plugin', 'marketplace', 'add', join(packageSource, 'plugins'), '--json'], options)
  assert.equal(legacy.status, 0, legacy.stderr)
  const oldPlugin = spawnSync(native, ['plugin', 'add', pluginId, '--json'], options)
  assert.equal(oldPlugin.status, 0, oldPlugin.stderr)
  writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(
    '[plugins."' + pluginId + '"]\nenabled = true', '[plugins."' + pluginId + '"]\nenabled = false'))
  checkRollbackFailure()
  const restored = spawnSync(native, ['plugin', 'list', '--marketplace', 'agent-hub-local', '--json'], options)
  assert.equal(restored.status, 0, restored.stderr)
  const priorPlugin = JSON.parse(restored.stdout).installed.find(plugin => plugin.pluginId === pluginId)
  assert.equal(priorPlugin.enabled, false)
  assert.equal(priorPlugin.source.path, join(packageSource, 'plugins', 'codex'))
  const clearConflict = spawnSync(native, ['mcp', 'remove', 'agent-hub'], options)
  assert.equal(clearConflict.status, 0, clearConflict.stderr)
  const checkInstall = result => {
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-installer-test-credential/)
    assert.match(result.stdout, /Installed build: sha256:abc123/)
  }
  const busy = install(installer, undefined, undefined, 'runtime-has-active-tasks')
  checkInstall(busy)
  assert.match(busy.stdout, /rerun\s+the\s+installer/)
  assert.doesNotMatch(busy.stdout, /restart\s+Windows/)
  const outdated = install(installer, undefined, [], 'older-companion-needs-restart')
  checkInstall(outdated)
  assert.match(outdated.stdout, /sign\s+out\s+or\s+restart\s+Windows/)

  const mcp = () => {
    const list = spawnSync(native, ['mcp', 'list', '--json'], options)
    assert.equal(list.status, 0, list.stderr)
    return JSON.parse(list.stdout).find(entry => entry.name === 'agent-hub')
  }
  const before = mcp()
  mkdirSync(join(packageSource, 'scripts'))
  mkdirSync(join(packageSource, 'assets'))
  mkdirSync(join(packageSource, 'node_modules', 'ws'), { recursive: true })
  writeFileSync(join(packageSource, 'node_modules', 'ws', 'package.json'), '{"name":"ws"}')
  writeFileSync(join(packageSource, 'dsh-agent-hub.tgz'), 'updated fixture with the same npm version')
  writeFileSync(join(packageSource, 'CODEX-BUNDLE.json'), '{"format":1,"package":"dsh-agent-hub.tgz"}')
  const offlineInstaller = join(packageSource, 'scripts', 'install-codex.ps1')
  copyFileSync(installer, offlineInstaller)
  checkInstall(install(offlineInstaller, ['-PackageManagerPath', join(fixture, 'unavailable-npm.cmd')]))

  assert.equal(readFileSync(join(profile, 'auth.json'), 'utf8'), auth)
  assert.equal(readFileSync(join(worker, 'config.json'), 'utf8'), 'existing-pairing')
  const server = mcp()
  assert.equal(server.enabled, true)
  assert.equal(server.transport.command, 'cmd.exe')
  assert.equal(server.transport.env.AGENT_HUB_NODE_BIN.toLowerCase(), process.execPath.toLowerCase())
  assert.equal(server.transport.env.AGENT_HUB_CODEX_BIN.toLowerCase(), native.toLowerCase())
  assert.ok(existsSync(server.transport.env.AGENT_HUB_COMPANION))
  assert.notEqual(server.transport.env.AGENT_HUB_COMPANION, before.transport.env.AGENT_HUB_COMPANION)
  assert.ok(existsSync(join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Agent Hub 管理（Codex）.lnk')))
  assert.ok(readFileSync(join(target, 'open-management.ps1'), 'utf8').includes(server.transport.env.AGENT_HUB_COMPANION))
  const launched = spawnSync(server.transport.command, server.transport.args, {
    ...options,
    cwd: server.transport.cwd,
    env: { ...env, ...server.transport.env, PATH: join(process.env.SystemRoot, 'System32') },
  })
  assert.equal(launched.status, 0, launched.stderr)
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).args), [
    ['refresh', 'codex'], ['status', 'codex'], ['refresh', 'codex'], ['open', 'codex'],
    ['refresh', 'codex'], ['status', 'codex'], ['mcp', 'codex'],
  ])
})
