import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CodexAdapter } from '../src/adapters/desktop/codex.js'
import { buildInfo } from '../src/build-info.js'
import { DesktopManager } from '../src/desktop/manager.js'
import { Hub } from '../src/hub.js'
import { temp, until } from './helpers.js'
import { testTLS } from './tls-fixture.js'

const fixture = fileURLToPath(new URL('./fixtures/desktop-codex-app-server.js', import.meta.url))
const existing = '01941c3d-472c-7b2f-9744-0dfe757987b1'
const dedicated = '01941c3d-472c-7b2f-9744-0dfe757987b2'

test('Codex onboarding previews local metadata, verifies the real workspace and keeps its existing binding', async t => {
  const dir = temp(t)
  const home = join(dir, 'worker')
  const cwd = realpathSync.native(process.cwd())
  const requests = []
  const manager = new DesktopManager({ runtime: 'codex', home, adapterFactory: ({ cwd }) => new CodexAdapter({
    cwd, spawnProcess: (_bin, _args, options) => {
      const child = spawn(process.execPath, [fixture, 'discovery'], options)
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (data, ...args) => { requests.push(JSON.parse(String(data))); return write(data, ...args) }
      return child
    },
  }) })
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(async () => { await manager.close(); await hub.close() })
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  assert.deepEqual(await manager.sessions(), { sessions: [
    { session_id: existing, title: 'Fixture project', cwd },
    { session_id: dedicated, title: null, cwd },
  ], truncated: false })
  assert.deepEqual(requests.map(m => m.method), ['initialize', 'initialized', 'thread/list', 'thread/list'])
  assert.equal(requests[3].params.cursor, 'page-two')
  const code = hub.createPair('master').code
  await assert.rejects(manager.pair({ hub: url, code, cwd: dir, session_id: existing }), { code: 'codex-session-workspace-mismatch' })
  assert.equal(existsSync(join(home, 'config.json')), false)
  await manager.pair({ hub: url, code, cwd, session_id: existing })
  const status = await until(async () => {
    const state = await manager.status()
    return state.worker?.connected && state.worker.endpoints[0].ready && state
  })
  assert.equal(status.config.cwd, cwd)
  assert.equal(status.session.title, 'Fixture project')
  assert.equal(status.worker.endpoints[0].session_id, existing)
  assert.equal(requests.some(m => m.method === 'thread/start' || m.method === 'turn/start'), false)
  await assert.rejects(manager.pair({ hub: url, code, cwd, session_id: null }), { code: 'already-paired-use-replace-explicitly' })
  assert.equal((await manager.status()).worker.endpoints[0].session_id, existing)
})

test('desktop preflight classifies TLS, protocol and code errors and reads the actual advertised build', async t => {
  const dir = temp(t)
  const tls = testTLS()
  const ca_pem = readFileSync(tls.certFile, 'utf8')
  const manager = new DesktopManager({ runtime: 'codex', home: join(dir, 'worker') })
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0, tls }).listen()
  t.after(async () => { await manager.close(); await hub.close() })
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const port = hub.server.address().port
  const url = 'https://127.0.0.1:' + port
  await assert.rejects(manager.preflight({ hub: url }), { code: 'hub-certificate-untrusted' })
  await assert.rejects(manager.preflight({ hub: url, ca_pem: 'not a PEM file' }), { code: 'invalid-certificate' })
  const check = await manager.preflight({ hub: url, ca_pem })
  assert.equal(check.hub, url)
  assert.equal(check.desktop_worker_profile, 'agent-hub-desktop')
  assert.ok(check.desktop_runtimes.includes('codex'))
  assert.ok(check.worker_types.includes('codex'))
  assert.equal(check.version, buildInfo().version)
  assert.equal(check.build, buildInfo().build)
  await assert.rejects(manager.pair({ hub: url, code: 'invalid', cwd: dir, ca_pem }), { code: 'invalid-pair-code' })
  hub.handleHttp = async (_req, res) => res.end(JSON.stringify({
    ok: true, protocol: 999, version: '9.9.9', build: 'sha256:incompatible', desktop_worker_profile: 'agent-hub-desktop', desktop_runtimes: ['codex'],
  }))
  await assert.rejects(manager.preflight({ hub: url, ca_pem }), error =>
    error.code === 'hub-incompatible-protocol' && error.hub_info.build === 'sha256:incompatible')
})

test('an occupied selected session can be retried after restart without another enrollment', async t => {
  const dir = temp(t)
  const home = join(dir, 'worker')
  const cwd = realpathSync.native(process.cwd())
  let mode = 'locked'
  const start = () => new DesktopManager({ runtime: 'codex', home, adapterFactory: ({ cwd }) => new CodexAdapter({
    cwd, spawnProcess: (_bin, _args, options) => spawn(process.execPath, [fixture, mode], options),
  }) })
  let manager = start()
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(async () => { await manager.close(); await hub.close() })
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  const code = hub.createPair('master').code
  await assert.rejects(manager.pair({ hub: url, code, cwd, session_id: existing }), { code: 'codex-session-busy' })
  assert.equal((await manager.status()).config.initial_session_id, existing)
  await manager.close()
  mode = 'discovery'
  manager = start()
  await manager.start()
  assert.equal((await manager.status()).config.initial_session_id, existing)
  assert.equal((await manager.bind({ session_id: existing })).session_id, existing)
  assert.equal(hub.listDevices('master').length, 1)
})

test('pairing into a new project thread waits for a valid code and sends no initial turn', async t => {
  const dir = temp(t)
  const cwd = realpathSync.native(dir)
  const requests = []
  const manager = new DesktopManager({ runtime: 'codex', home: join(dir, 'worker'), adapterFactory: ({ cwd }) => new CodexAdapter({
    cwd, spawnProcess: (_bin, _args, options) => {
      const child = spawn(process.execPath, [fixture], options)
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (data, ...args) => { requests.push(JSON.parse(String(data))); return write(data, ...args) }
      return child
    },
  }) })
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(async () => { await manager.close(); await hub.close() })
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  await assert.rejects(manager.pair({ hub: url, code: 'invalid', cwd, session_id: null }), { code: 'invalid-pair-code' })
  assert.deepEqual(requests, [])
  await manager.pair({ hub: url, code: hub.createPair('master').code, cwd, session_id: null })
  const status = await manager.status()
  assert.equal(status.worker.endpoints[0].session_id, dedicated)
  assert.deepEqual(status.session, { title: 'DSH Codex worker', cwd })
  assert.deepEqual(requests.filter(m => m.method === 'thread/start').map(m => m.params), [{ cwd, ephemeral: false }])
  assert.equal(requests.some(m => m.method === 'turn/start'), false)
})
