import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Store } from '../src/store.js'
import { CodexAdapter } from '../src/adapters/desktop/codex.js'

const fixture = fileURLToPath(new URL('./fixtures/desktop-codex-app-server.js', import.meta.url))
const existing = '01941c3d-472c-7b2f-9744-0dfe757987b1'
const dedicated = '01941c3d-472c-7b2f-9744-0dfe757987b2'
const turnId = '01941c3d-472c-7b2f-9744-0dfe757987c1'
const cwd = fileURLToPath(new URL('..', import.meta.url))

function adapter(t, mode = 'normal', extra = {}) {
  const store = extra.store || new Store(':memory:')
  const requests = []
  const runtime = new CodexAdapter({ cwd, timeoutMs: 2000, ...extra, spawnProcess(bin, args, options) {
    assert.equal(bin, 'codex')
    assert.deepEqual(args, ['app-server', '--listen', 'stdio://'])
    const child = spawn(process.execPath, [fixture, mode], options)
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = (data, ...args) => { requests.push(JSON.parse(String(data))); return write(data, ...args) }
    return child
  } })
  runtime.setStore(store)
  t.after(async () => { await runtime.close(); if (!extra.store) store.close() })
  return { runtime, requests, store }
}

function task(id = 'one', session_id = existing) {
  return { id, session_id, attempt_id: `attempt-${id}`, binding_version: 2, runtime: 'codex', prompt: `prompt for ${id}` }
}

function deferred() { return Promise.withResolvers() }

test('refresh requires an explicit binding and creation sends no turn', async (t) => {
  const { runtime, requests } = adapter(t)
  await assert.rejects(runtime.ensure(null, cwd), { code: 'desktop-session-not-bound' })
  assert.deepEqual(requests, [])
  assert.deepEqual(await runtime.bindSession(null, cwd), { session_id: dedicated })
  await runtime.ensure({ session_id: dedicated }, cwd)
  assert.deepEqual(requests.map((m) => m.method), ['initialize', 'initialized', 'thread/start', 'thread/name/set', 'thread/read'])
  assert.equal(requests[2].params.ephemeral, false)
})

test('validates the original workspace before asking Codex to resume an existing thread', async (t) => {
  const { runtime, requests } = adapter(t, 'wrong-cwd')
  await assert.rejects(runtime.bindSession(existing, cwd), { code: 'codex-session-workspace-mismatch' })
  assert.deepEqual(requests.map((m) => m.method), ['initialize', 'initialized', 'thread/read'])
})

test('a native writer lock leaves the thread unavailable without starting a turn', async (t) => {
  const { runtime, requests } = adapter(t, 'locked')
  await assert.rejects(runtime.bindSession(existing, cwd), { code: 'codex-session-busy' })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 0)
})

test('two consecutive turns use the exact session and relay only final answer text', async (t) => {
  const { runtime, requests } = adapter(t)
  await runtime.bindSession(existing, cwd)
  await runtime.ensure({ session_id: existing }, cwd)
  const starts = []
  const first = { ...task(), prompt: `prompt for one\n${'x'.repeat(70 * 1024)}\nattached local-input.txt\noutput local-output`, input_attachments: [{ path: 'local-input.txt' }], output_dir: 'local-output' }
  assert.deepEqual(await runtime.run(first, { started: (id) => starts.push(id) }), { status: 'completed', answer: 'Final answer 1' })
  assert.deepEqual(await runtime.run(task('two'), { started: (id) => starts.push(id) }), { status: 'completed', answer: 'Final answer 2' })
  assert.equal(starts[0], turnId)
  assert.notEqual(starts[0], starts[1])
  assert.equal(requests.filter((m) => m.method === 'thread/resume').length, 1)
  const sent = requests.filter((m) => m.method === 'turn/start')
  assert.deepEqual(sent.map((m) => m.params.threadId), [existing, existing])
  assert.equal(sent[0].params.input[0].text, first.prompt)
})

test('replays a durably attested terminal result across adapters and rejects mismatched attempts', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const { runtime } = adapter(t, 'normal', { store })
  await runtime.bindSession(existing, cwd)
  const result = await runtime.run(task(), { started() {} })
  await runtime.close()
  const replay = adapter(t, 'normal', { store })
  assert.deepEqual(await replay.runtime.reconcile({ ...task(), native_turn_id: turnId }), result)
  assert.equal(await replay.runtime.reconcile({ ...task(), attempt_id: 'different', native_turn_id: turnId }), null)
  assert.equal(await replay.runtime.reconcile({ ...task(), native_turn_id: 'different' }), null)
  assert.deepEqual(replay.requests, [])
})

test('interrupts only the matching task and waits for native terminal evidence', async (t) => {
  const { runtime, requests } = adapter(t, 'hold')
  await runtime.bindSession(existing, cwd)
  const started = deferred()
  const running = runtime.run(task(), { started: started.resolve })
  assert.equal(await started.promise, turnId)
  assert.deepEqual(await runtime.run(task('two'), {}), { status: 'failed', reason: 'codex-session-busy' })
  await assert.rejects(runtime.cancel(task('other')), { code: 'codex-turn-unavailable' })
  await runtime.cancel({ ...task(), native_turn_id: turnId })
  assert.deepEqual(await running, { status: 'cancelled', reason: 'codex-turn-interrupted' })
  assert.deepEqual(requests.find((m) => m.method === 'turn/interrupt').params, { threadId: existing, turnId })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 1)
})

test('bridges an attested one-time approval and denies unsupported requests', async (t) => {
  const { runtime, requests } = adapter(t, 'approve')
  await runtime.bindSession(existing, cwd)
  const waiting = deferred()
  const resolutions = []
  const running = runtime.run(task(), { interaction: waiting.resolve, resolved: (id) => resolutions.push(id) })
  const interaction = await waiting.promise
  assert.equal(interaction.kind, 'approval')
  assert.equal(interaction.arguments.command, 'Get-ChildItem')
  assert.equal(requests.some((m) => m.id === 'approval-1' && m.result), false)
  await assert.rejects(runtime.decision(task(), interaction, 'always'), { code: 'invalid-decision' })
  await runtime.decision(task(), interaction, 'allowed-once')
  assert.deepEqual(resolutions, [interaction.interaction_id])
  assert.deepEqual(await running, { status: 'completed', answer: 'Final answer 1' })
  assert.deepEqual(requests.find((m) => m.id === 'approval-1').result, { decision: 'accept' })
  assert.equal(requests.find((m) => m.id === 'unsupported').error.code, -32601)
})

test('file approval shows the exact paths and rejects session-wide grants', async (t) => {
  const { runtime, requests } = adapter(t, 'file-approval')
  await runtime.bindSession(existing, cwd)
  const waiting = deferred()
  const running = runtime.run(task(), { interaction: waiting.resolve })
  const interaction = await waiting.promise
  assert.equal(interaction.tool_name, 'Codex file change')
  assert.deepEqual(interaction.arguments, { paths: ['project-file.txt'], reason: 'Update requested file' })
  await runtime.decision(task(), interaction, 'rejected')
  assert.deepEqual(await running, { status: 'completed', answer: 'Final answer 1' })
  assert.deepEqual(requests.find((m) => m.id === 'grant-root').result, { decision: 'decline' })
  assert.deepEqual(requests.find((m) => m.id === 'patch').result, { decision: 'decline' })
})

test('accepts only valid answers to attested native questions', async (t) => {
  const { runtime, requests } = adapter(t, 'question')
  await runtime.bindSession(existing, cwd)
  const waiting = deferred()
  const running = runtime.run(task(), { interaction: waiting.resolve })
  const interaction = await waiting.promise
  assert.equal(interaction.kind, 'question')
  assert.deepEqual(interaction.questions, [{ id: 'style', question: 'Which style?', options: [{ label: 'Brief', description: 'Short answer' }] }])
  await assert.rejects(runtime.decision(task(), interaction, { answers: [{ id: 'style', selected: [], custom: 'injected option' }] }), { code: 'invalid-answer' })
  await runtime.decision(task(), interaction, { answers: [{ id: 'style', selected: ['Brief'] }] })
  assert.deepEqual(await running, { status: 'completed', answer: 'Final answer 1' })
  assert.deepEqual(requests.find((m) => m.id === 'question-1').result, { answers: { style: { answers: ['Brief'] } } })
  assert.equal(requests.find((m) => m.id === 'secret-question').error.code, -32601)
})

test('a turn that never reports completion stays uncertain after the wait expires', async (t) => {
  const { runtime, requests } = adapter(t, 'hold', { turnTimeoutMs: 100 })
  await runtime.bindSession(existing, cwd)
  await assert.rejects(runtime.run(task()), { code: 'codex-turn-timeout' })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 1)
})

test('thread unavailability before submission produces a classified failure', async (t) => {
  const { runtime, requests } = adapter(t, 'busy-on-run')
  await runtime.bindSession(existing, cwd)
  assert.deepEqual(await runtime.run(task()), { status: 'failed', reason: 'codex-session-busy' })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 0)
})

test('native completion without an attested final answer reports the missing answer', async (t) => {
  const { runtime } = adapter(t, 'no-answer')
  await runtime.bindSession(existing, cwd)
  const result = await runtime.run(task())
  assert.deepEqual(result, { status: 'failed', reason: 'codex-final-answer-unavailable' })
  assert.deepEqual(await runtime.reconcile(task()), result)
})

test('lost submission acknowledgement is never replayed', async (t) => {
  const { runtime, requests } = adapter(t, 'lost-start')
  await runtime.bindSession(existing, cwd)
  await assert.rejects(runtime.run(task(), {}), { code: 'codex-app-server-disconnected' })
  assert.equal(await runtime.reconcile(task()), null)
  await assert.rejects(runtime.run(task(), {}), { code: 'codex-submission-unconfirmed' })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 1)
})

test('recovers exact terminal history after a disconnect following turn attestation', async (t) => {
  const { runtime, requests } = adapter(t, 'lost-terminal')
  await runtime.bindSession(existing, cwd)
  await assert.rejects(runtime.run(task(), {}), { code: 'codex-app-server-disconnected' })
  assert.deepEqual(await runtime.reconcile({ ...task(), native_turn_id: turnId }), { status: 'completed', answer: 'Persisted answer' })
  assert.equal(requests.filter((m) => m.method === 'turn/start').length, 1)
})

test('caps native output before parsing oversized frames and keeps submission uncertain', async (t) => {
  const { runtime } = adapter(t, 'oversized', { maxLineBytes: 4096 })
  await runtime.bindSession(existing, cwd)
  await assert.rejects(runtime.run(task(), {}), { code: 'codex-app-server-frame-too-large' })
  assert.equal(await runtime.reconcile(task()), null)
})
