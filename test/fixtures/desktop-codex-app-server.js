import readline from 'node:readline'
import { resolve } from 'node:path'

const [mode] = process.argv.slice(2)
const existing = '01941c3d-472c-7b2f-9744-0dfe757987b1'
const dedicated = '01941c3d-472c-7b2f-9744-0dfe757987b2'
const turnId = '01941c3d-472c-7b2f-9744-0dfe757987c1'
const cwd = process.cwd()
let initialized = false
let threadId
let currentTurn
let turnCount = 0
const titles = new Map()

function send(value) { process.stdout.write(`${JSON.stringify(value)}\n`) }
function result(id, value) { send({ id, result: value }) }
function notification(method, params) { send({ method, params }) }
function thread(id) {
  return {
    id, sessionId: id, cwd: mode === 'wrong-cwd' ? resolve(cwd, 'different-workspace') : cwd,
    ephemeral: false, canAcceptDirectInput: true, createdAt: 1740000000, updatedAt: 1740000000,
    cliVersion: '0.171.0', name: titles.get(id) ?? (mode === 'discovery' && id === existing ? 'Fixture project' : null),
    preview: 'private first prompt', projectId: null, status: currentTurn ? { type: 'active', activeFlags: [] } : { type: threadId === id ? 'idle' : 'notLoaded' },
    historyMode: 'paginated', modelProvider: 'openai', source: 'appServer', turns: [],
  }
}
function turn(id, status, items = []) { return { id, status, items, itemsView: 'full', error: null, startedAt: 1740000000 } }
function agent(id, text, phase = 'final_answer') { return { type: 'agentMessage', id, phase, text } }
function finish(status) {
  const id = currentTurn
  if (status === 'completed') {
    notification('item/completed', { threadId, turnId: id, item: agent('commentary', 'Private progress', 'commentary') })
    notification('item/completed', { threadId: 'other', turnId: id, item: agent('unrelated', 'Wrong thread text') })
    notification('item/completed', { threadId, turnId: 'other', item: agent('unrelated', 'Wrong turn text') })
    notification('item/completed', { threadId, turnId: id, item: { type: 'commandExecution', id: 'command', aggregatedOutput: 'raw command output' } })
    if (mode !== 'no-answer') notification('item/completed', { threadId, turnId: id, item: agent('final', `Final answer ${turnCount}`) })
  }
  currentTurn = null
  notification('turn/completed', { threadId, turn: turn(id, status) })
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result: reply } = JSON.parse(line)
  if (method === 'initialize') {
    result(id, { userAgent: 'fixture', codexHome: cwd, platformFamily: 'windows', platformOs: 'windows' })
  } else if (method === 'initialized') {
    initialized = true
  } else if (!initialized) {
    throw Error('initialize handshake missing')
  } else if (method === 'thread/list' && mode === 'discovery') {
    if (params.cursor === 'page-two') {
      result(id, { data: [thread(existing), thread(dedicated)], nextCursor: null })
    } else {
      result(id, { data: [
        thread(existing),
        { ...thread('working'), status: { type: 'active', activeFlags: [] } },
        { ...thread('missing-directory'), cwd: resolve(cwd, 'different-workspace') },
        { ...thread('private'), ephemeral: true },
      ], nextCursor: 'page-two' })
    }
  } else if (method === 'thread/start') {
    threadId = dedicated
    result(id, { thread: thread(threadId) })
  } else if (method === 'thread/name/set') {
    titles.set(params.threadId, params.name)
    result(id, {})
  } else if (method === 'thread/read') {
    const value = thread(params.threadId)
    if (mode === 'busy-on-run' && threadId === params.threadId) value.status = { type: 'active', activeFlags: [] }
    result(id, { thread: value })
  } else if (method === 'thread/resume') {
    if (mode === 'locked') {
      send({ id, error: { code: -32600, message: 'thread is already open in another app' } })
    } else {
      threadId = params.threadId
      result(id, { thread: thread(threadId) })
    }
  } else if (method === 'thread/unsubscribe') {
    if (threadId === params.threadId) threadId = null
    result(id, {})
  } else if (method === 'turn/start') {
    if (mode === 'lost-start') return process.exit(0)
    currentTurn = ++turnCount === 1 ? turnId : `${turnId}-${turnCount}`
    if (mode === 'oversized') return process.stdout.write('z'.repeat(5000))
    notification('turn/started', { threadId, turn: turn(currentTurn, 'inProgress') })
    result(id, { turn: turn(currentTurn, 'inProgress') })
    if (mode === 'lost-terminal') return setTimeout(() => process.exit(0), 25)
    if (mode === 'approve') {
      send({ method: 'item/commandExecution/requestApproval', id: 'approval-1', params: { threadId, turnId: currentTurn, itemId: 'command', startedAtMs: 1740000000000, command: 'Get-ChildItem', cwd, availableDecisions: ['accept', 'decline'] } })
      send({ method: 'new/unsupported/request', id: 'unsupported', params: { threadId, turnId: currentTurn } })
    } else if (mode === 'file-approval') {
      const patch = { type: 'fileChange', id: 'file-item', changes: [{ path: 'project-file.txt', kind: { type: 'update' }, diff: 'raw patch' }], status: 'inProgress' }
      notification('item/started', { threadId, turnId: currentTurn, item: patch })
      const params = { threadId, turnId: currentTurn, itemId: patch.id, reason: 'Update requested file', startedAtMs: 1740000000000 }
      send({ method: 'item/fileChange/requestApproval', id: 'grant-root', params: { ...params, grantRoot: cwd } })
      send({ method: 'item/fileChange/requestApproval', id: 'patch', params })
    } else if (mode === 'question') {
      const question = { id: 'style', header: 'Answer style', question: 'Which style?', options: [{ label: 'Brief', description: 'Short answer' }] }
      const params = { threadId, turnId: currentTurn, itemId: 'question-item', isBlocking: true, questions: [question] }
      send({ method: 'item/tool/requestUserInput', id: 'secret-question', params: { ...params, questions: [{ ...question, isSecret: true }] } })
      send({ method: 'item/tool/requestUserInput', id: 'question-1', params })
    } else if (mode !== 'hold') {
      finish('completed')
    }
  } else if (method === 'turn/interrupt') {
    result(id, {})
    finish('interrupted')
  } else if (method === 'thread/turns/list') {
    result(id, { data: [turn('other-turn', 'completed', [agent('unrelated', 'Wrong persisted turn')]), turn(turnId, 'completed', [agent('final', 'Persisted answer')])], nextCursor: null, backwardsCursor: null })
  } else if (!method && id === 'approval-1') {
    if (reply?.decision !== 'accept') throw Error('expected explicit approval')
    setTimeout(() => {
      notification('serverRequest/resolved', { threadId, requestId: id })
      finish('completed')
    }, 50)
  } else if (!method && ['patch', 'question-1'].includes(id)) {
    notification('serverRequest/resolved', { threadId, requestId: id })
    finish('completed')
  } else if (method !== undefined) {
    throw Error(`unexpected request: ${method}`)
  }
})
