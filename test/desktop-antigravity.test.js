import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../src/adapters/desktop/antigravity.js'
import { Store } from '../src/store.js'

const fixture = fileURLToPath(new URL('./fixtures/desktop-antigravity-acp.js', import.meta.url))

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-hub-antigravity-'))
  const database = join(cwd, 'worker.sqlite')
  const journal = join(cwd, 'acp.jsonl')
  const children = []
  const adapters = []
  const stores = []
  t.after(async () => {
    for (const adapter of adapters) await adapter.close()
    await Promise.all(children)
    for (const store of stores) store.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  function makeAdapter() {
    const adapter = new AntigravityAdapter({ cwd, bin: process.execPath, requestTimeout: 3000, promptTimeout: 3000,
      spawnProcess(bin, args, options) {
        assert.equal(bin, process.execPath)
        assert.deepEqual(args, ['acp'])
        assert.equal(options.cwd, cwd)
        assert.equal(options.shell, undefined)
        const child = spawn(bin, [fixture, journal], options)
        children.push(once(child, 'close'))
        return child
      },
    })
    const store = new Store(database)
    adapter.setStore(store)
    adapters.push(adapter)
    stores.push(store)
    return adapter
  }
  const frames = () => readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse)
  return { cwd, frames, makeAdapter, waitForExit: () => children.at(-1) }
}

function task(id, prompt, session_id = 'acp-new') {
  return { id, prompt, session_id, runtime: 'antigravity', attempt_id: 'attempt-1', binding_version: 1 }
}

function waitInteraction() {
  const interaction = Promise.withResolvers()
  const resolved = []
  const turn = Promise.withResolvers()
  return {
    hooks: { started: turn.resolve, interaction: interaction.resolve, resolved: id => resolved.push(id) },
    interaction: interaction.promise, turn: turn.promise, resolved,
  }
}

test('ACP requires an explicit binding and carries two consecutive turns in the same session', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await assert.rejects(adapter.ensure(null, cwd), { code: 'desktop-session-not-bound' })
  assert.throws(frames, { code: 'ENOENT' })
  assert.deepEqual(await adapter.bindSession(null, cwd), { session_id: 'acp-new' })
  assert.deepEqual(await adapter.ensure({ session_id: 'acp-new' }, cwd), { session_id: 'acp-new' })
  assert.deepEqual(await adapter.ensure({ session_id: 'acp-new' }, cwd), { session_id: 'acp-new' })
  await assert.rejects(adapter.ensure({ session_id: 'acp-new' }, join(cwd, 'wrong')), { code: 'antigravity-workspace-mismatch' })
  const starts = []
  const first = await adapter.run(task('one', 'first'), { started: id => starts.push(id) })
  const second = await adapter.run(task('two', 'second'), { started: id => starts.push(id) })
  assert.deepEqual(first, { status: 'completed', answer: '中文🙂 turn 1' })
  assert.deepEqual(second, { status: 'completed', answer: '中文🙂 turn 2' })
  const sent = frames()
  assert.deepEqual(sent.map(frame => frame.method), ['initialize', 'session/new', 'session/prompt', 'session/prompt'])
  assert.deepEqual(sent.slice(2).map(frame => frame.id), starts)
  assert.notEqual(starts[0], starts[1])
  assert.equal(sent[2].params.prompt[0].text, 'first')
})

test('ACP shares the same session recovery when Worker refresh and dispatch overlap', async t => {
  const { cwd, frames, makeAdapter, waitForExit } = setup(t)
  const adapter = makeAdapter()
  const binding = await adapter.bindSession(null, cwd)
  assert.equal((await adapter.run(task('unload', 'exit after response'))).status, 'completed')
  await waitForExit()
  const refreshed = adapter.ensure(binding, cwd)
  const dispatched = adapter.run(task('after-recovery', 'next'))
  assert.deepEqual(await refreshed, binding)
  assert.deepEqual(await dispatched, { status: 'completed', answer: '中文🙂 turn 1' })
  assert.deepEqual(frames().slice(-3).map(frame => frame.method), ['initialize', 'session/resume', 'session/prompt'])
})

test('ACP verifies a listed session and project before resuming and denies unknown or mismatched IDs', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await assert.rejects(adapter.bindSession('gui-only', cwd), { code: 'antigravity-session-unavailable' })
  await assert.rejects(adapter.bindSession('wrong-workspace', cwd), { code: 'antigravity-workspace-mismatch' })
  await assert.rejects(adapter.bindSession('missing-at-resume', cwd), { code: 'antigravity-session-unavailable' })
  assert.deepEqual(await adapter.bindSession('acp-existing', cwd), { session_id: 'acp-existing' })
  assert.deepEqual(frames().filter(frame => frame.method === 'session/resume').map(frame => frame.params.sessionId), ['missing-at-resume', 'acp-existing'])
  await adapter.close()
  const restarted = makeAdapter()
  assert.deepEqual(await restarted.ensure({ session_id: 'acp-existing' }, cwd), { session_id: 'acp-existing' })
  assert.deepEqual(frames().slice(-2).map(frame => frame.method), ['initialize', 'session/resume'])
})

test('ACP journals the exact terminal result before returning and never replays an unknown submission', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await adapter.bindSession(null, cwd)
  const done = task('done', 'normal')
  const unknown = task('unknown', 'disconnect')
  const completed = await adapter.run(done, { started: id => { done.native_turn_id = id } })
  const restarted = makeAdapter()
  assert.deepEqual(await restarted.reconcile(done), completed)
  await assert.rejects(adapter.run(unknown, { started: id => { unknown.native_turn_id = id } }), { code: 'antigravity-submission-unknown' })
  await adapter.close()
  assert.equal(await restarted.reconcile({ ...done, native_turn_id: 'unrelated' }), null)
  assert.equal(await restarted.reconcile({ ...done, session_id: 'unrelated' }), null)
  assert.equal(await restarted.reconcile({ ...done, attempt_id: 'unrelated' }), null)
  assert.equal(await restarted.reconcile({ ...done, binding_version: 2 }), null)
  assert.equal(await restarted.reconcile(unknown), null)
  await assert.rejects(restarted.run(unknown, {}), { code: 'antigravity-submission-unknown' })
  assert.equal(frames().filter(frame => frame.method === 'session/prompt').length, 2)
})

test('ACP keeps malformed native terminal responses uncertain', async t => {
  const { cwd, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await adapter.bindSession(null, cwd)
  const submitted = task('malformed', 'malformed response')
  await assert.rejects(adapter.run(submitted, {}), { code: 'antigravity-submission-unknown' })
  assert.equal(await adapter.reconcile(submitted), null)
})

test('ACP matches one-time decisions to the exact attempt and never grants a persistent approval', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await adapter.bindSession(null, cwd)
  const work = task('approval', 'permission')
  const pending = waitInteraction()
  const result = adapter.run(work, pending.hooks)
  const interaction = await pending.interaction
  assert.equal(interaction.kind, 'approval')
  assert.equal(interaction.tool_name, 'write_file')
  assert.deepEqual(interaction.arguments.input, { path: 'note.txt' })
  assert.ok(!JSON.stringify(interaction).includes('TEST-PRIVATE'))
  await assert.rejects(adapter.bindSession(null, cwd), { code: 'runtime-has-active-tasks' })
  await assert.rejects(adapter.run(task('overlap', 'next')), { code: 'runtime-has-active-tasks' })
  const saved = { native_id: interaction.interaction_id }
  await assert.rejects(adapter.decision({ ...work, attempt_id: 'unrelated' }, saved, 'allowed-once'), { code: 'interaction-not-pending' })
  await assert.rejects(adapter.decision(work, saved, 'allowed-always'), { code: 'invalid-decision' })
  await adapter.decision(work, saved, 'allowed-once')
  assert.deepEqual(await result, { status: 'completed', answer: '' })
  assert.deepEqual(pending.resolved, [saved.native_id])
  const denied = task('denied', 'permission')
  const denial = waitInteraction()
  const deniedResult = adapter.run(denied, denial.hooks)
  await adapter.decision(denied, { native_id: (await denial.interaction).interaction_id }, 'rejected')
  assert.equal((await deniedResult).status, 'completed')
  const persistent = task('persistent', 'persistent option only')
  const persistentPending = waitInteraction()
  const persistentResult = adapter.run(persistent, persistentPending.hooks)
  const persistentId = { native_id: (await persistentPending.interaction).interaction_id }
  await adapter.decision(persistent, persistentId, 'allowed-once')
  assert.equal((await persistentResult).status, 'cancelled')
  assert.deepEqual(frames().filter(frame => frame.id === 7).map(frame => frame.result.outcome), [
    { outcome: 'selected', optionId: 'once' }, { outcome: 'selected', optionId: 'deny' }, { outcome: 'cancelled' },
  ])
})

test('ACP cancellation is a notification and completes only at the prompt response', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await adapter.bindSession(null, cwd)
  const work = task('cancel', 'cancel')
  const pending = waitInteraction()
  const result = adapter.run(work, pending.hooks)
  work.native_turn_id = await pending.turn
  const { interaction_id } = await pending.interaction
  await assert.rejects(adapter.cancel({ ...work, native_turn_id: 'unrelated' }), { code: 'unknown-native-turn' })
  await adapter.cancel(work)
  assert.equal((await result).status, 'cancelled')
  assert.deepEqual(pending.resolved, [interaction_id])
  assert.deepEqual(frames().slice(-2), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-new' } },
    { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } },
  ])
  assert.equal((await adapter.reconcile(work)).status, 'cancelled')
})

test('ACP elicitation validates the user answer before returning form content', async t => {
  const { cwd, frames, makeAdapter } = setup(t)
  const adapter = makeAdapter()
  await adapter.bindSession(null, cwd)
  const work = task('question', 'question')
  const pending = waitInteraction()
  const result = adapter.run(work, pending.hooks)
  const interaction = await pending.interaction
  assert.equal(interaction.kind, 'question')
  assert.equal(interaction.questions[0].id, 'strategy')
  assert.deepEqual(interaction.questions[0].options.map(option => option.label), ['careful', 'quick'])
  const saved = { native_id: interaction.interaction_id }
  await assert.rejects(adapter.decision(work, saved, { answers: [{ id: 'strategy', custom: 'other' }] }), { code: 'invalid-answer' })
  await adapter.decision(work, saved, { answers: [{ id: 'strategy', selected: ['careful'] }] })
  assert.equal((await result).status, 'completed')
  assert.deepEqual(pending.resolved, [saved.native_id])
  assert.deepEqual(frames()[0].params.clientCapabilities.elicitation, { form: {} })
})
