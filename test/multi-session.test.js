import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Hub } from '../src/hub.js'
import { Worker } from '../src/worker.js'
import { Store } from '../src/store.js'
import { DESKTOP_PROFILE } from '../src/runtime-kind.js'
import { SESSION_ROUTING } from '../src/protocol.js'
import { AntigravityAdapter } from '../src/adapters/desktop/antigravity.js'
import { CodexAdapter } from '../src/adapters/desktop/codex.js'
import { FakeAdapter, temp, until } from './helpers.js'

const codexFixture = fileURLToPath(new URL('./fixtures/desktop-codex-app-server.js', import.meta.url))
const acpFixture = fileURLToPath(new URL('./fixtures/desktop-antigravity-acp.js', import.meta.url))
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

class MultiSessionDesktopAdapter extends FakeAdapter {
  constructor(sessions) {
    super()
    this.sessions = sessions
    this.boundId = sessions[0].session_id
    this.activePerSession = new Map()
    this.maxConcurrentBySession = new Map()
    this.maxConcurrentTotal = 0
    this.currentTotal = 0
  }
  setStore(store) { this.store = store }
  async bindSession(id) {
    this.boundId = id || this.sessions[0].session_id
    return { session_id: this.boundId }
  }
  async ensure(binding) {
    if (!binding?.session_id) throw Object.assign(new Error('desktop-session-not-bound'), { code: 'desktop-session-not-bound' })
    return { session_id: binding.session_id }
  }
  async listSessions() {
    return { sessions: this.sessions.map((s) => ({ ...s })), truncated: false }
  }
  async run(task, hooks) {
    const cur = (this.activePerSession.get(task.session_id) || 0) + 1
    this.activePerSession.set(task.session_id, cur)
    this.maxConcurrentBySession.set(task.session_id, Math.max(cur, this.maxConcurrentBySession.get(task.session_id) || 0))
    this.currentTotal++
    this.maxConcurrentTotal = Math.max(this.maxConcurrentTotal, this.currentTotal)
    this.runs.push(task)
    hooks.started('turn-' + task.id)
    try {
      return await new Promise((resolve, reject) => this.pending.set(task.id, { resolve, reject, hooks, session_id: task.session_id }))
    } finally {
      this.activePerSession.set(task.session_id, (this.activePerSession.get(task.session_id) || 1) - 1)
      this.currentTotal--
    }
  }
  failUncertain(id, code = 'native-crash') {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.reject(Object.assign(new Error(code), { code }))
  }
}

async function createHubAndWorker(t, runtime, sessions) {
  const dir = temp(t)
  const hub = new Hub({ dbPath: join(dir, 'hub.sqlite'), host: '127.0.0.1', port: 0, allowInsecure: true, adminToken: 'admin-token' })
  await hub.listen()
  t.after(() => hub.close())
  const port = hub.server.address().port
  hub.bindMaster({ session_id: 'master-1', bot_id: 'bot-1', target_id: 'user-1' })
  const pair = hub.createPair('master-1')
  const enrolled = hub.enroll({ code: pair.code, name: `${runtime}-box`, worker_profile: DESKTOP_PROFILE, runtime })
  const adapter = new MultiSessionDesktopAdapter(sessions)
  const worker = new Worker({
    dbPath: join(dir, 'worker.sqlite'),
    localPort: 0,
    config: {
      hub: `http://127.0.0.1:${port}`,
      device_id: enrolled.device_id,
      token: enrolled.token,
      local_token: 'local-token',
      cwd: dir,
      worker_profile: DESKTOP_PROFILE,
      runtime,
      runtimes: [runtime],
    },
    adapters: { [runtime]: adapter },
  })
  await worker.start()
  t.after(() => worker.close())
  await worker.bindSession(runtime, sessions[0].session_id)
  const endpointId = `${enrolled.device_id}:${runtime}`
  await until(() => hub.listDevices('master-1').some((d) => d.id === enrolled.device_id && d.online && d.endpoints.some((e) => e.id === endpointId && e.ready)))
  await until(() => hub.listSessions('master-1', { runtime }).length >= sessions.length)
  return { dir, hub, worker, adapter, deviceId: enrolled.device_id, endpointId }
}

test('parallel execution across different sessions and strict serialization within the same session', async (t) => {
  const sessions = [
    { session_id: 'sess-alpha', title: 'Alpha Payment Service', cwd: 'D:\\work\\alpha-pay', last_active_at: '2026-12-08T10:00:00.000Z' },
    { session_id: 'sess-beta', title: 'Beta Auth Gateway', cwd: 'D:\\work\\beta-auth', last_active_at: '2026-12-08T09:00:00.000Z' },
  ]
  const { hub, adapter, endpointId } = await createHubAndWorker(t, 'codex', sessions)

  // Dispatch two tasks to sess-alpha and one to sess-beta at the same time.
  const tAlpha1 = hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-alpha', prompt: 'Fix payment retry bug' })
  const tBeta1 = hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-beta', prompt: 'Add OAuth2 PKCE flow' })
  const tAlpha2 = hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-alpha', prompt: 'Add unit tests for payment retry' })

  // sess-alpha (tAlpha1) and sess-beta (tBeta1) must run concurrently, while tAlpha2 waits.
  await until(() => adapter.pending.has(tAlpha1.id) && adapter.pending.has(tBeta1.id))
  assert.equal(adapter.pending.has(tAlpha2.id), false)
  assert.equal(adapter.maxConcurrentTotal, 2)
  assert.equal(adapter.maxConcurrentBySession.get('sess-alpha'), 1)
  assert.equal(adapter.maxConcurrentBySession.get('sess-beta'), 1)

  // Finish tAlpha1 -> tAlpha2 starts immediately while tBeta1 is still running.
  adapter.finish(tAlpha1.id, { status: 'completed', answer: 'Fixed payment retry' })
  await until(() => adapter.pending.has(tAlpha2.id))
  assert.equal(adapter.maxConcurrentBySession.get('sess-alpha'), 1)

  adapter.finish(tBeta1.id, { status: 'completed', answer: 'Added PKCE' })
  adapter.finish(tAlpha2.id, { status: 'completed', answer: 'Added retry tests' })

  await until(() => [tAlpha1.id, tBeta1.id, tAlpha2.id].every((id) => hub.task('master-1', id).status === 'completed'))
  assert.equal(hub.task('master-1', tAlpha1.id).session_id, 'sess-alpha')
  assert.equal(hub.task('master-1', tAlpha1.id).cwd, 'D:\\work\\alpha-pay')
  assert.equal(hub.task('master-1', tBeta1.id).session_id, 'sess-beta')
  assert.equal(hub.task('master-1', tBeta1.id).cwd, 'D:\\work\\beta-auth')
})

test('session catalog sync, bilingual keyword search, and candidate ranking', async (t) => {
  const sessions = [
    { session_id: 'sess-order', title: '订单履约中心重构', cwd: 'D:\\repos\\order-fulfillment', last_active_at: '2026-12-08T11:00:00.000Z' },
    { session_id: 'sess-order-ui', title: '订单后台前端页面', cwd: 'D:\\repos\\order-admin-web', last_active_at: '2026-12-08T10:30:00.000Z' },
    { session_id: 'sess-ml', title: 'Embedding Pipeline', cwd: 'D:\\repos\\vector-search', last_active_at: '2026-12-08T12:00:00.000Z' },
  ]
  const { hub, adapter, endpointId } = await createHubAndWorker(t, 'antigravity', sessions)

  // Ambiguous Chinese keyword "订单" returns both order sessions sorted by relevance/recency.
  const orderMatches = hub.searchSessions('master-1', { query: '订单' })
  assert.equal(orderMatches.length, 2)
  assert.deepEqual(orderMatches.map((s) => s.session_id), ['sess-order', 'sess-order-ui'])

  // Specific directory/English keyword matches uniquely.
  const uniqueMatch = hub.searchSessions('master-1', { query: 'vector-search' })
  assert.equal(uniqueMatch.length, 1)
  assert.equal(uniqueMatch[0].session_id, 'sess-ml')
  assert.equal(uniqueMatch[0].runtime, 'antigravity')
  assert.equal(uniqueMatch[0].online, true)

  // Task completion enriches local index keywords and syncs back to Hub.
  const task = hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-ml', prompt: '优化 qdrant 索引分片策略' })
  await until(() => adapter.pending.has(task.id))
  adapter.finish(task.id, { status: 'completed', answer: '已完成 qdrant 分片优化并压测通过' })
  await until(() => hub.task('master-1', task.id).status === 'completed')
  await until(() => hub.searchSessions('master-1', { query: 'qdrant' }).length === 1)
  const kwMatch = hub.searchSessions('master-1', { query: 'qdrant' })
  assert.equal(kwMatch[0].session_id, 'sess-ml')
  assert.ok(kwMatch[0].last_summary.includes('qdrant'))
})

test('uncertain dynamic session blocks only itself and does not block other sessions', async (t) => {
  const sessions = [
    { session_id: 'sess-default', title: 'Default Session', cwd: 'D:\\work\\default', last_active_at: '2026-12-08T10:00:00.000Z' },
    { session_id: 'sess-broken', title: 'Broken Session', cwd: 'D:\\work\\broken', last_active_at: '2026-12-08T09:00:00.000Z' },
  ]
  const { hub, adapter, endpointId } = await createHubAndWorker(t, 'codex', sessions)

  const broken = hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-broken', prompt: 'crash mid-run' })
  await until(() => adapter.pending.has(broken.id))
  adapter.failUncertain(broken.id, 'native-crash')
  await until(() => hub.task('master-1', broken.id).status === 'uncertain')

  // Default fixed session (without target_session_id) remains unaffected and executable.
  const healthy = hub.dispatch('master-1', { endpoint_id: endpointId, prompt: 'run on default fixed session' })
  await until(() => adapter.pending.has(healthy.id))
  assert.equal(adapter.runs.at(-1).session_id, 'sess-default')
  adapter.finish(healthy.id, { status: 'completed', answer: 'default ok' })
  await until(() => hub.task('master-1', healthy.id).status === 'completed')

  // Reconcile resolves the uncertain dynamic task without re-running it.
  const runsBefore = adapter.runs.filter((r) => r.id === broken.id).length
  adapter.results.set(broken.id, { status: 'completed', answer: 'recovered after crash' })
  await until(() => hub.task('master-1', broken.id).status === 'completed')
  assert.equal(adapter.runs.filter((r) => r.id === broken.id).length, runsBefore)
})

test('rejects dynamic session routing for peers without session-routing capability', async (t) => {
  const sessions = [
    { session_id: 'sess-1', title: 'One', cwd: 'D:\\work\\one', last_active_at: '2026-12-08T10:00:00.000Z' },
  ]
  const { hub, deviceId, endpointId } = await createHubAndWorker(t, 'codex', sessions)
  const conn = hub.connections.get(deviceId)
  conn.capabilities = conn.capabilities.filter((cap) => cap !== SESSION_ROUTING)
  assert.throws(
    () => hub.dispatch('master-1', { endpoint_id: endpointId, target_session_id: 'sess-other', prompt: 'hello' }),
    { code: 'session-routing-unsupported' }
  )
})

test('AntigravityAdapter listSessions and dynamic target_session_id routing via ACP', async (t) => {
  const cwd = temp(t)
  const journal = join(cwd, 'acp.jsonl')
  const store = new Store(':memory:')
  const adapter = new AntigravityAdapter({
    cwd, bin: process.execPath, requestTimeout: 3000, promptTimeout: 3000,
    spawnProcess(bin, args, options) {
      assert.deepEqual(args, ['acp'])
      return spawn(bin, [acpFixture, journal], options)
    },
  })
  adapter.setStore(store)
  t.after(async () => { await adapter.close(); store.close() })

  // Bind default session 'acp-new', then list sessions and dynamically route to 'acp-existing'.
  assert.deepEqual(await adapter.bindSession(null, cwd), { session_id: 'acp-new' })
  const listed = await adapter.listSessions(cwd)
  assert.equal(listed.truncated, false)
  assert.ok(listed.sessions.some((s) => s.session_id === 'acp-existing'))

  const dynamicTask = {
    id: 'dyn-acp-1', attempt_id: 'att-1', binding_version: 1, runtime: 'antigravity',
    session_id: 'acp-existing', target_session_id: 'acp-existing', cwd, prompt: 'dynamic acp prompt',
  }
  const result = await adapter.run(dynamicTask, { started() {} })
  assert.equal(result.status, 'completed')
  assert.ok(result.answer.includes('中文🙂'))
  assert.deepEqual(await adapter.reconcile(dynamicTask), result)
})

test('CodexAdapter dynamic target_session_id routing via persistent app-server stdio', async (t) => {
  const existing = '01941c3d-472c-7b2f-9744-0dfe757987b1'
  const dedicated = '01941c3d-472c-7b2f-9744-0dfe757987b2'
  const store = new Store(':memory:')
  const requests = []
  const adapter = new CodexAdapter({
    cwd: repoRoot, timeoutMs: 2000,
    spawnProcess(_bin, args, options) {
      assert.deepEqual(args, ['app-server', '--listen', 'stdio://'])
      const child = spawn(process.execPath, [codexFixture, 'normal'], options)
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (data, ...rest) => { requests.push(JSON.parse(String(data))); return write(data, ...rest) }
      return child
    },
  })
  adapter.setStore(store)
  t.after(async () => { await adapter.close(); store.close() })

  // Default binding is 'dedicated', dynamic task targets 'existing' on the same app-server.
  assert.deepEqual(await adapter.bindSession(null, repoRoot), { session_id: dedicated })
  const dynamicTask = {
    id: 'dyn-codex-1', attempt_id: 'att-1', binding_version: 1, runtime: 'codex',
    session_id: existing, target_session_id: existing, prompt: 'dynamic codex prompt',
  }
  const result = await adapter.run(dynamicTask, { started() {} })
  assert.deepEqual(result, { status: 'completed', answer: 'Final answer 1' })
  assert.deepEqual(await adapter.reconcile(dynamicTask), result)
  // Dynamic non-default thread must be unsubscribed immediately after turn completion to release its writer lock.
  const unsubscribes = requests.filter((m) => m.method === 'thread/unsubscribe')
  assert.deepEqual(unsubscribes.map((m) => m.params.threadId), [existing])
})
