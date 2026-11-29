import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../src/adapters/desktop/antigravity.js'
import { CodexAdapter } from '../src/adapters/desktop/codex.js'
import { Hub } from '../src/hub.js'
import { DesktopManager } from '../src/desktop/manager.js'
import { MasterCoordinator } from '../src/master.js'
import { pairDesktopWorker } from '../src/pairing.js'
import { frame } from '../src/protocol.js'
import { DESKTOP_PROFILE } from '../src/runtime-kind.js'
import { FakeAdapter, temp, until } from './helpers.js'

test('both desktop profiles are separately paired, start offline until bound, and run only their fixed native session', async t => {
  const dir = temp(t)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0, attachmentSourceDir: dir }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  const archive = Buffer.from('文件内容')
  writeFileSync(join(dir, 'input.txt'), archive)
  const endpoints = []
  for (const runtime of ['codex', 'antigravity']) {
    const adapter = new FakeAdapter()
    adapter.ensure = async binding => {
      if (!binding?.session_id) throw Object.assign(new Error('bind first'), { code: 'desktop-session-not-bound' })
      return { session_id: binding.session_id }
    }
    adapter.bindSession = async id => ({ session_id: id || runtime + '-dedicated' })
    const home = join(dir, 'worker-' + runtime)
    let manager = new DesktopManager({ runtime, home, adapterFactory: () => adapter })
    t.after(() => manager.close())
    await manager.start()
    assert.equal((await manager.status()).paired, false)
    await manager.pair({ hub: url, code: hub.createPair('master').code, name: runtime, cwd: dir })
    const device = await until(() => hub.listDevices('master').find(e => e.name === runtime && e.online))
    const endpoint = device.id + ':' + runtime
    endpoints.push(endpoint)
    assert.equal(device.endpoints[0].ready, false)
    assert.throws(() => hub.dispatch('master', { endpoint_id: endpoint, prompt: 'execute' }), /offline/)
    const binding = await manager.bind({ session_id: null })
    assert.equal(binding.session_id, runtime + '-dedicated')
    await until(() => hub.listDevices('master').find(e => e.id === device.id)?.endpoints[0].ready)
    assert.equal((await manager.check()).connected, true)
    for (let i = 0; i < 2; i++) {
      const job = hub.dispatch('master', { endpoint_id: endpoint, prompt: 'Use Codex or Antigravity to finish', attachments: ['input.txt'], return_attachments: true })
      await assert.rejects(manager.bind({ session_id: 'different-session' }), /runtime-has-active-tasks/)
      const run = await until(() => adapter.runs[i])
      assert.equal(run.id, job.id)
      assert.equal(run.runtime, runtime)
      assert.equal(run.session_id, binding.session_id)
      assert.equal(job.codex_call, undefined)
      assert.deepEqual(readFileSync(run.input_attachments[0].path), archive)
      writeFileSync(join(run.output_dir, 'really-produced.txt'), archive)
      adapter.finish(job.id, { status: 'completed', answer: 'final reply' })
      const completed = await until(() => {
        const done = hub.task('master', job.id)
        return done.status === 'completed' && done
      })
      assert.equal(completed.result.answer, 'final reply')
      assert.deepEqual(readFileSync(completed.result.attachments[0].path), archive)
      assert.equal(hub.store.get('mailbox', job.id).state, 'pending')
      if (i === 0) {
        await manager.close()
        await until(() => !hub.listDevices('master').find(e => e.id === device.id).online)
        manager = new DesktopManager({ runtime, home, adapterFactory: () => adapter })
        await manager.start()
        await until(() => hub.listDevices('master').find(e => e.id === device.id)?.endpoints[0].ready)
      }
    }
  }
  assert.notEqual(endpoints[0].split(':')[0], endpoints[1].split(':')[0])
})

test('dispatches through each native adapter and persists only its final result for DSH', async t => {
  const dir = temp(t)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  for (const [runtime, Adapter, fixture, args, answer] of [
    ['codex', CodexAdapter, 'desktop-codex-app-server.js', [], 'Final answer 1'],
    ['antigravity', AntigravityAdapter, 'desktop-antigravity-acp.js', [join(dir, 'acp.jsonl')], '中文🙂 turn 1'],
  ]) {
    const fixturePath = fileURLToPath(new URL('./fixtures/' + fixture, import.meta.url))
    const manager = new DesktopManager({ runtime, home: join(dir, runtime), adapterFactory: ({ cwd }) => new Adapter({
      cwd, bin: process.execPath, spawnProcess: (_bin, _args, options) => spawn(process.execPath, [fixturePath, ...args], options),
    }) })
    t.after(() => manager.close())
    await manager.pair({ hub: url, code: hub.createPair('master').code, name: runtime, cwd: dir })
    const binding = await manager.bind({ session_id: null })
    const device = await until(() => hub.listDevices('master').find(e => e.name === runtime && e.online && e.endpoints[0].ready))
    const job = hub.dispatch('master', { endpoint_id: device.id + ':' + runtime, prompt: 'Finish the fixture task' })
    const done = await until(() => {
      const task = hub.task('master', job.id)
      return task.result && task
    })
    assert.equal(done.session_id, binding.session_id)
    assert.equal(done.status, 'completed')
    assert.equal(done.result.answer, answer)
    assert.ok(done.native_turn_id)
    assert.equal(hub.store.get('mailbox', job.id).state, 'pending')
    assert.equal(hub.searchTasks('master', { session_id: binding.session_id })[0].id, job.id)
    if (runtime === 'antigravity') {
      const questionJob = hub.dispatch('master', { endpoint_id: device.id + ':' + runtime, prompt: 'multiple answers' })
      const question = await until(() => hub.store.all('interactions').find(i => i.task_id === questionJob.id))
      const submitAnswer = (id, text) => {
        hub.store.put('human_messages', { id, master_id: 'master', text, created_at: Date.now() })
        return MasterCoordinator.prototype.answerQuestion.call({ hub }, 'master', question.id, id)
      }
      submitAnswer('first-answer', 'quick')
      await until(() => hub.store.all('mailbox').find(mail => mail.interaction_id === question.id && mail.reason === 'invalid-answer'))
      assert.equal(hub.store.get('interactions', question.id).resolved, false)
      assert.equal(hub.store.get('interactions', question.id).decision_pending, false)
      submitAnswer('corrected-answer', '["careful","quick"]')
      await until(() => hub.task('master', questionJob.id).status === 'completed')
      assert.equal(hub.store.get('interactions', question.id).resolved, true)
    }
    await manager.close()
  }
})

test('pairing pins the native runtime and a legacy token cannot claim the desktop profile', async t => {
  const dir = temp(t)
  const hub = new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 })
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const old = hub.enroll({ code: hub.createPair('master').code, name: 'old' })
  const code = hub.createPair('master').code
  assert.throws(() => hub.enroll({ code, name: 'wrong runtime', worker_profile: DESKTOP_PROFILE, runtime: 'harness' }), /unsupported-worker-profile/)
  const native = hub.enroll({ code, name: 'codex', worker_profile: DESKTOP_PROFILE, runtime: 'codex' })
  assert.equal(native.runtime, 'codex')
  const announce = runtime => frame('hello', { worker_profile: DESKTOP_PROFILE, endpoints: [{ runtime, session_id: 'fixed', binding_version: 1, ready: true }] })
  assert.throws(() => hub.handleMessage({ device: hub.store.get('devices', old.device_id) }, announce('codex')), /worker-profile-mismatch/)
  assert.throws(() => hub.handleMessage({ device: hub.store.get('devices', native.device_id) }, announce('antigravity')), /worker-profile-mismatch/)
})

test('pairing preflight preserves a code when the Hub does not advertise desktop support', async t => {
  const dir = temp(t)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  hub.handleHttp = async (_req, res) => res.end(JSON.stringify({ ok: true, runtime: 'harness' }))
  const code = hub.createPair('master').code
  const hubUrl = 'http://127.0.0.1:' + hub.server.address().port
  await assert.rejects(pairDesktopWorker(join(dir, 'desktop'), 'codex', { hub: hubUrl, code, name: 'codex', cwd: dir }), /hub-does-not-support-desktop-workers/)
  assert.ok(hub.enroll({ code, name: 'still valid' }).device_id)
})

test('cold start interrupts a task that never reached the runtime and a missing workspace still permits unpairing', async t => {
  const dir = temp(t)
  const cwd = join(dir, 'workspace')
  mkdirSync(cwd)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const hubUrl = 'http://127.0.0.1:' + hub.server.address().port
  const adapter = new FakeAdapter()
  adapter.bindSession = async () => ({ session_id: 'fixed' })
  const create = () => new DesktopManager({ runtime: 'codex', home: join(dir, 'worker'), adapterFactory: () => adapter })
  let manager = create()
  t.after(() => manager.close())
  await manager.pair({ hub: hubUrl, code: hub.createPair('master').code, name: 'Codex worker', cwd })
  await manager.bind({ session_id: null })
  const device = await until(() => hub.listDevices('master').find(d => d.online && d.endpoints[0]?.ready))
  manager.current.worker.schedule = () => {}
  const job = hub.dispatch('master', { endpoint_id: device.id + ':codex', prompt: 'must never run' })
  await until(() => hub.task('master', job.id).status === 'accepted')
  await manager.close()
  manager = create()
  await manager.start()
  await until(() => hub.task('master', job.id).status === 'interrupted')
  assert.equal(hub.task('master', job.id).result.reason, 'worker-restarted-before-start')
  assert.equal(adapter.runs.length, 0)
  await manager.close()
  rmdirSync(cwd)
  manager = create()
  await manager.start()
  assert.equal((await manager.status()).phase, 'error')
  assert.equal((await manager.unpair()).unpaired, true)
  assert.equal((await manager.status()).paired, false)
})

test('an in-place desktop upgrade refuses active work and freezes a drained endpoint', async t => {
  const dir = temp(t)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'test-token', port: 0 }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'user' })
  const adapter = new FakeAdapter()
  adapter.bindSession = async () => ({ session_id: 'fixed' })
  const manager = new DesktopManager({ runtime: 'codex', home: join(dir, 'worker'), adapterFactory: () => adapter })
  t.after(() => manager.close())
  const hubUrl = 'http://127.0.0.1:' + hub.server.address().port
  await manager.pair({ hub: hubUrl, code: hub.createPair('master').code, name: 'Codex worker', cwd: dir })
  await manager.bind({ session_id: null })
  const device = await until(() => hub.listDevices('master').find(d => d.online && d.endpoints[0]?.ready))
  const endpoint_id = device.id + ':codex'
  const task = hub.dispatch('master', { endpoint_id, prompt: 'continue executing during attempted upgrade' })
  await assert.rejects(async () => manager.current.worker.prepareDesktopRestart(), /runtime-has-active-tasks/)
  await until(() => adapter.runs.length === 1)
  adapter.finish(task.id)
  await until(() => hub.task('master', task.id).status === 'completed')
  await manager.current.worker.prepareDesktopRestart()
  assert.throws(() => hub.dispatch('master', { endpoint_id, prompt: 'stop accepting during upgrade' }), /offline/)
  assert.equal((await manager.status()).worker.endpoints[0].session_id, 'fixed')
})
