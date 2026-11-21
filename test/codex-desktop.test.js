import assert from 'node:assert/strict'
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.js'
import { CodexDesktop } from '../src/adapters/codex-desktop.js'
import { temp } from './helpers.js'

const session = '00000000-0000-4000-8000-000000000001'
const event = (type, payload) => JSON.stringify({ type, payload }) + '\n'
const native = (type, turn_id, fields) => event('event_msg', { type, turn_id, ...fields })

function fixture(t, invoke) {
  const home = temp(t)
  const store = new Store(':memory:')
  t.after(() => store.close())
  const path = join(home, 'rollout.jsonl')
  const cwd = home
  const write = (lines) => appendFileSync(path, lines)
  writeFileSync(path, event('session_meta', { id: session, cwd }) + native('task_started', 'old') + native('task_complete', 'old', { last_agent_message: 'old answer' }))
  const db = new DatabaseSync(join(home, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads (id, rollout_path, cwd, title, name, archived, updated_at)')
  db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(session, path, cwd, 'Alpha analysis', '', 0, 1)
  db.close()
  const options = { platform: 'win32', home, invoke, timeout: 15, poll: 2 }
  const desktop = new CodexDesktop(store, options)
  const task = { id: 'job-one', attempt_id: 'attempt-one', codex_call: { mode: 'resume', session_id: session, project_path: cwd }, codex_request: '多行\n"quoted" prompt' }
  return { store, desktop, options, task, write, path }
}

test('absence of desktop delegates to Harness and never opens a window', async t => {
  const actions = []
  const { desktop, task } = fixture(t, async request => { actions.push(request.action); return { state: 'absent' } })
  assert.equal(await desktop.run(task, {}), null)
  assert.deepEqual(actions, ['probe'])
})

test('desktop sends once, and completes only from the matching new native turn', async t => {
  let sends = 0
  const { desktop, task, write, path } = fixture(t, async ({ action, message, session_id }) => {
    if (action === 'probe') return { state: 'present' }
    assert.equal(action, 'send')
    assert.equal(session_id, session)
    sends++
    assert.ok(statSync(path).size > 0)
    assert.ok(message.endsWith(task.codex_request))
    write(native('task_started', 'new') + native('user_message', 'new', { message }) + native('task_complete', 'wrong', { last_agent_message: 'mismatched reply' }) + native('task_complete', 'new', { last_agent_message: 'new answer' }))
    return { state: 'invoked' }
  })
  const turns = []
  const result = await desktop.run(task, { started: id => turns.push(id) })
  assert.equal(result.status, 'completed')
  assert.equal(JSON.parse(result.answer).answer, 'new answer')
  assert.deepEqual(turns, ['new'])
  assert.equal((await desktop.run(task, {})).status, 'completed')
  assert.equal(sends, 1)
})

test('a click timeout stays uncertain and a new instance reconciles without submitting again', async t => {
  let message, sends = 0
  const { desktop, options, store, task, write } = fixture(t, async request => {
    if (request.action === 'probe') return { state: 'present' }
    sends++; message = request.message
    write(native('task_started', 'later') + native('user_message', 'later', { message }) + native('task_complete', 'other', { last_agent_message: 'unrelated' }))
    return { state: 'indeterminate' }
  })
  await assert.rejects(desktop.run(task, {}), { code: 'codex-desktop-send-unconfirmed' })
  const restarted = new CodexDesktop(store, options)
  assert.equal(await restarted.reconcile(task), null)
  await assert.rejects(restarted.run(task, {}), { code: 'codex-desktop-send-unconfirmed' })
  write(native('task_complete', 'later', { last_agent_message: 'late final reply' }))
  assert.equal(JSON.parse((await restarted.reconcile(task)).answer).answer, 'late final reply')
  assert.equal(sends, 1)
})

test('an unfinished native turn blocks desktop send and does not fall back to CLI', async t => {
  const { desktop, task, write } = fixture(t, async ({ action }) => {
    assert.equal(action, 'probe')
    return { state: 'present' }
  })
  write(native('task_started', 'running'))
  const result = await desktop.run(task, {})
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'codex-desktop-busy')
})

test('desktop discovery uses the native index without clicking a chat and preserves an exact resume target', async t => {
  const actions = []
  const { desktop, task } = fixture(t, async ({ action }) => { actions.push(action); return { state: 'present' } })
  const found = await desktop.run({ ...task, codex_call: { mode: 'search', query: 'Continue Alpha analysis' } }, {})
  assert.deepEqual(JSON.parse(found.answer).codex_session_search.candidates, [
    { session_id: session, title: 'Alpha analysis', cwd: task.codex_call.project_path, state: 'idle' },
  ])
  assert.deepEqual(actions, ['probe'])
})

test('desktop mismatch is a pre-send failure and never delegates to Harness', async t => {
  const actions = []
  const { desktop, task } = fixture(t, async ({ action }) => {
    actions.push(action)
    return action === 'probe' ? { state: 'present' } : { state: 'blocked', reason: 'codex-desktop-session-mismatch' }
  })
  assert.equal((await desktop.run(task, {})).reason, 'codex-desktop-session-mismatch')
  assert.equal((await desktop.reconcile(task)).status, 'failed')
  assert.equal((await desktop.run(task, {})).status, 'failed')
  assert.deepEqual(actions, ['probe', 'send'])
})
