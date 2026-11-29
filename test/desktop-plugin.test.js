import assert from 'node:assert/strict'
import { exec, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { runDesktopMcp } from '../src/desktop/mcp.js'
import { startDesktopUi } from '../src/desktop/ui.js'
import { temp, until } from './helpers.js'

const token = '1234567890'.repeat(6) + 'abcd'

function managerFixture() {
  const config = { token: 'private-worker-credential', ca_pem: 'private-pair-certificate' }
  const status = { runtime: 'codex', phase: 'unpaired', paired: false, worker: null, config }
  return {
    status: () => status,
    pair({ hub, code, name, cwd }) {
      assert.equal(code, 'fixture-pairing-code')
      Object.assign(config, { hub, name, cwd })
      status.phase = 'running'
      status.paired = true
      status.worker = { connected: true, endpoints: [], active_tasks: [] }
    },
    check: () => ({ connected: true, latency_ms: 9 }),
    bind({ session_id }) {
      status.worker.endpoints = [{ runtime: 'codex', session_id: session_id ?? 'new-session', ready: true }]
    },
    unpair() {
      status.phase = 'unpaired'
      status.paired = false
      status.worker = null
    },
  }
}

function send(ui, path, { body = {}, method = 'POST', ...headers } = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = request(ui.origin + path, {
      method,
      headers: {
        origin: ui.origin, authorization: `Bearer ${token}`,
        'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers,
      },
    }, async (response) => {
      const chunks = []
      for await (const chunk of response) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString()
      const value = response.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : raw
      resolve({ status: response.statusCode, headers: response.headers, value })
    })
    req.on('error', reject)
    req.end(data)
  })
}

test('browser management rejects invalid origin, rebind Host and absent credentials before calling the manager', async t => {
  const ui = await startDesktopUi({ manager: managerFixture(), token })
  t.after(ui.close)
  for (const [headers, expected] of [
    [{ origin: 'https://example.test' }, 403],
    [{ host: 'example.test' }, 403],
    [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ origin: '' }, 403],
    [{ authorization: 'Bearer invalid' }, 401],
  ]) {
    const response = await send(ui, '/api/pair', headers)
    assert.equal(response.status, expected)
  }
  assert.equal((await send(ui, '/api/pair', { method: 'GET' })).status, 405)
  assert.equal((await send(ui, '/api/arbitrary-method')).status, 404)
  assert.equal((await send(ui, '/api/status')).value.paired, false)
})

test('loopback browser pairs, checks, selects a fixed session explicitly and unpairs', async t => {
  const ui = await startDesktopUi({ manager: managerFixture(), token })
  t.after(ui.close)
  assert.equal(new URL(ui.url).hostname, '127.0.0.1')
  assert.equal(new URL(ui.url).hash, '#' + token)
  const page = await send(ui, '/', { method: 'GET' })
  assert.equal(page.status, 200)
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.doesNotMatch(page.value, new RegExp(token))
  const body = { hub: 'https://example.test', code: 'fixture-pairing-code', cwd: '/example/work', name: 'Laptop' }
  const paired = await send(ui, '/api/pair', { body })
  assert.equal(paired.value.paired, true)
  assert.doesNotMatch(JSON.stringify(paired), /private-worker-credential|private-pair-certificate|fixture-pairing-code/)
  assert.equal((await send(ui, '/api/check')).value.latency_ms, 9)
  assert.equal((await send(ui, '/api/bind')).status, 400)
  const created = await send(ui, '/api/bind', { body: { session_id: null } })
  assert.equal(created.value.session_id, 'new-session')
  const bound = await send(ui, '/api/bind', { body: { session_id: 'existing-session' } })
  assert.equal(bound.value.session_id, 'existing-session')
  assert.equal((await send(ui, '/api/unpair')).value.paired, false)
})

test('management preflight and session discovery accept minimal authenticated payloads', async t => {
  const manager = managerFixture()
  manager.preflight = input => {
    assert.deepEqual(input, { hub: 'https://example.test', ca_pem: 'selected PEM' })
    return { hub: input.hub, build: 'sha256:example', worker_types: ['codex'] }
  }
  manager.sessions = () => ({ sessions: [{ session_id: 'fixture', title: 'Project', cwd: 'C:/work' }], truncated: false })
  const ui = await startDesktopUi({ manager, token })
  t.after(ui.close)
  const body = { hub: 'https://example.test', ca_pem: 'selected PEM' }
  assert.equal((await send(ui, '/api/preflight', { body: { ...body, code: 'pair-code' } })).status, 400)
  assert.equal((await send(ui, '/api/preflight', { body, authorization: 'Bearer invalid' })).status, 401)
  assert.deepEqual((await send(ui, '/api/preflight', { body })).value,
    { hub: body.hub, build: 'sha256:example', worker_types: ['codex'] })
  assert.equal((await send(ui, '/api/sessions', { body: { cwd: 'arbitrary' } })).status, 400)
  assert.equal((await send(ui, '/api/sessions')).value.sessions[0].title, 'Project')
})

test('management restart acknowledges a drained owner and refuses while work is active', { timeout: 2000 }, async t => {
  const manager = managerFixture()
  let blocked = true
  manager.prepareRestart = () => {
    if (blocked) throw Object.assign(new Error('busy'), { code: 'runtime-has-active-tasks' })
  }
  const stop = Promise.withResolvers()
  const ui = await startDesktopUi({ manager, token, onRestart: stop.resolve })
  t.after(ui.close)
  assert.equal((await send(ui, '/api/restart', { authorization: 'Bearer invalid' })).status, 401)
  assert.equal((await send(ui, '/api/restart')).status, 409)
  blocked = false
  assert.deepEqual((await send(ui, '/api/restart')).value, { restarting: true })
  await stop.promise
})

test('management stops a drained owner even if the restart client disconnects', { timeout: 2000 }, async t => {
  const manager = managerFixture()
  const preparing = Promise.withResolvers()
  const drained = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  manager.prepareRestart = async () => { preparing.resolve(); await drained.promise }
  const ui = await startDesktopUi({ manager, token, onRestart: stopped.resolve })
  t.after(ui.close)
  const req = request(ui.origin + '/api/restart', { method: 'POST', headers: {
    origin: ui.origin, authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': 2,
  } })
  req.on('error', () => {})
  req.end('{}')
  await preparing.promise
  const disconnected = new Promise(resolve => req.once('close', resolve))
  req.destroy()
  await disconnected
  await send(ui, '/api/status')
  drained.resolve()
  await stopped.promise
})

async function connectMcp(t, runtime, extensions, overrides = {}) {
  const input = new PassThrough(), output = new PassThrough()
  const reader = createInterface({ input: output })[Symbol.asyncIterator]()
  const done = runDesktopMcp({ runtime, input, output, getStatus: () => managerFixture().status(), ...overrides })
  t.after(async () => { input.end(); output.end(); await done })
  let id = 0
  const call = async (method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    const next = await reader.next()
    const message = JSON.parse(next.value)
    assert.equal(message.id, id)
    return message
  }
  const initialized = await call('initialize', {
    protocolVersion: '2025-11-25', capabilities: { extensions }, clientInfo: { name: 'test', version: '1' },
  })
  assert.equal(initialized.result.protocolVersion, '2025-11-25')
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  return call
}

test('Antigravity MCP advertises a global App and supplies its HTML without management credentials', async t => {
  let browserOpened = false
  const call = await connectMcp(t, 'antigravity', { 'io.modelcontextprotocol/ui': {}, 'com.google.antigravity/ui': { entrypoints: ['global'] } }, {
    openManagement() { browserOpened = true; return 'http://127.0.0.1:9999/#should-never-leave-process' },
  })
  const { tools } = (await call('tools/list')).result
  const status = tools.find(tool => tool.name === 'agent_hub_status')
  assert.deepEqual(status._meta['com.google.antigravity/ui'].entrypoints, [{ type: 'global', title: 'Agent Hub' }])
  const { contents } = (await call('resources/read', { uri: status._meta.ui.resourceUri })).result
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.match(contents[0].text, /ui\/initialize/)
  assert.deepEqual(tools.find(tool => tool.name === 'agent_hub_open_management')._meta.ui.visibility, ['app'])
  const opened = await call('tools/call', { name: 'agent_hub_open_management', arguments: {} })
  assert.equal(browserOpened, true)
  assert.doesNotMatch(JSON.stringify(opened), /should-never-leave-process/)
  const response = await call('tools/call', { name: 'agent_hub_status' })
  assert.equal(response.result.structuredContent.paired, false)
  assert.doesNotMatch(JSON.stringify(response), /private-worker-credential|private-pair-certificate/)
})

test('plain Codex MCP reports the browser command and rejects management tool calls', async t => {
  const call = await connectMcp(t, 'codex', {})
  assert.deepEqual((await call('tools/list')).result.tools.map(({ name }) => name), ['agent_hub_status'])
  const result = (await call('tools/call', { name: 'agent_hub_status' })).result
  assert.match(result.content[0].text, /agent-hub-companion open codex/)
  for (const name of ['agent_hub_open_management', 'agent_hub_pair', 'agent_hub_bind', 'agent_hub_unpair']) {
    assert.equal((await call('tools/call', { name })).error.code, -32602)
  }
})

test('foreground companions contend for one owner in the same runtime home', async t => {
  const home = temp(t)
  const args = [join(import.meta.dirname, '..', 'bin', 'agent-hub-companion.js'), 'serve', 'codex', '--home', home]
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true }))
  const exits = children.map(child => once(child, 'exit'))
  t.after(async () => { for (const child of children) child.kill(); await Promise.all(exits) })
  const ownerFile = join(home, 'companion-codex.json')
  const currentOwner = () => { try { return JSON.parse(readFileSync(ownerFile, 'utf8')).pid } catch { return null } }
  const pid = await until(currentOwner)
  const owner = children.find(child => child.pid === pid)
  assert.ok(owner)
  const { stdout } = await promisify(execFile)(process.execPath, [args[0], 'status', 'codex', '--home', home], { windowsHide: true })
  assert.deepEqual(JSON.parse(stdout), { runtime: 'codex', paired: false, connected: false, bound: false, ready: false, active_tasks: 0 })
  assert.equal(currentOwner(), pid)
  owner.kill()
  const nextPid = await until(() => currentOwner() !== pid && currentOwner())
  assert.equal(nextPid, children.find(child => child !== owner).pid)
})

test('a symlinked npm binary still runs the companion entry point', async t => {
  const link = join(temp(t), 'agent-hub-companion')
  try { symlinkSync(join(import.meta.dirname, '..', 'bin', 'agent-hub-companion.js'), link, 'file') }
  catch (error) {
    if (error.code === 'EPERM' && process.platform === 'win32') { t.skip('File symlinks are disabled by Windows'); return }
    throw error
  }
  await assert.rejects(promisify(execFile)(process.execPath, [link]), error => error.code === 1 && /Usage: agent-hub-companion/.test(error.stderr))
})

test('copied desktop plugins launch the companion from the npm global prefix', async t => {
  const root = temp(t)
  const pluginRoot = join(root, 'plugins')
  cpSync(join(import.meta.dirname, '..', 'plugins'), pluginRoot, { recursive: true })
  const fixture = join(root, 'npm-prefix', 'node_modules', 'dsh-agent-hub', 'bin', 'agent-hub-companion.js')
  mkdirSync(dirname(fixture), { recursive: true })
  writeFileSync(fixture, 'exports.run = args => process.stdout.write(JSON.stringify(args))\n')
  const codex = join(pluginRoot, 'codex'), antigravity = join(pluginRoot, 'antigravity')
  const sidecar = join(antigravity, 'sidecars', 'worker')
  const cases = [
    [codex, 'mcp.json', 'agent-hub', ['mcp', 'codex']],
    [codex, '.mcp.json', 'agent-hub', ['mcp', 'codex']],
    [antigravity, 'mcp_config.json', 'agent_hub', ['mcp', 'antigravity']],
    [sidecar, 'sidecar.json', null, ['serve', 'antigravity']],
  ]
  const env = { ...process.env, npm_config_prefix: join(root, 'npm-prefix') }
  delete env.AGENT_HUB_COMPANION
  delete env.NODE_PATH
  for (const [cwd, filename, server, expected] of cases) {
    const config = JSON.parse(readFileSync(join(cwd, filename), 'utf8'))
    const entry = server ? config.mcpServers[server] : config
    assert.equal(entry.command, 'node')
    const args = entry.args.map(arg => arg.replace('${PLUGIN_ROOT}', cwd))
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd, env, windowsHide: true })
    assert.deepEqual(JSON.parse(stdout), expected)
  }
  const hook = JSON.parse(readFileSync(join(codex, 'hooks', 'hooks.json'), 'utf8')).hooks.SessionStart[0].hooks[0]
  const hookEnv = { ...env, PATH: dirname(process.execPath) + delimiter + (env.PATH || ''), PLUGIN_ROOT: codex }
  const { stdout } = await promisify(exec)(hook.command, { cwd: root, env: hookEnv, windowsHide: true })
  assert.deepEqual(JSON.parse(stdout), ['start', 'codex'])
})
