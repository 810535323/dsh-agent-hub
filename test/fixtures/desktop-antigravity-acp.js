import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [journal] = process.argv.slice(2)
const cwd = process.cwd()
let sessionId
let prompt
let turn = 0
let permission
let question

const packet = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'
const send = value => process.stdout.write(packet(value))
const reply = (id, result) => ({ id, result })
const update = (text, sessionUpdate = 'agent_message_chunk', session = sessionId) => ({
  method: 'session/update', params: { sessionId: session, update: { sessionUpdate, content: { type: 'text', text } } },
})

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line)
  const { method, id, params, result, error } = request
  assert.equal(request.jsonrpc, '2.0')
  appendFileSync(journal, JSON.stringify(request) + '\n')
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    send(reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } }))
  } else if (method === 'session/new') {
    assert.deepEqual(params, { cwd, mcpServers: [] })
    sessionId = 'acp-new'
    send(reply(id, { sessionId }))
  } else if (method === 'session/list') {
    assert.equal(params.cwd, cwd)
    if (params.cursor === 'page-two') send(reply(id, { sessions: [{ sessionId: 'acp-existing', cwd }] }))
    else send(reply(id, { sessions: [{ sessionId: 'wrong-workspace', cwd: join(cwd, 'wrong') }, { sessionId: 'missing-at-resume', cwd }], nextCursor: 'page-two' }))
  } else if (method === 'session/resume') {
    assert.deepEqual(params, { sessionId: params.sessionId, cwd, mcpServers: [] })
    if (params.sessionId === 'missing-at-resume') {
      send({ id, error: { code: -32002, message: 'Native error should not leave this process' } })
      continue
    }
    assert.ok(['acp-existing', 'acp-new'].includes(params.sessionId))
    sessionId = params.sessionId
    send(reply(id, {}))
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sessionId)
    assert.equal(params.prompt.length, 1)
    assert.equal(params.prompt[0].type, 'text')
    prompt = request
    turn++
    const { text } = params.prompt[0]
    if (text === 'disconnect') {
      process.stderr.write('TEST-PRIVATE-NATIVE-LOG')
      await new Promise(resolve => process.stdout.write(packet(update('partial response')), resolve))
      process.exit(0)
    }
    if (text === 'exit after response') {
      await new Promise(resolve => process.stdout.write(packet(reply(id, { stopReason: 'end_turn' })), resolve))
      process.exit(0)
    }
    if (text === 'malformed response') {
      send(reply(id, { stopReason: 'unrecognized' }))
      continue
    }
    if (text === 'permission' || text === 'cancel' || text === 'persistent option only') {
      permission = 7
      send({ method: 'session/request_permission', id: permission, params: {
        sessionId,
        toolCall: { toolCallId: 'call-1', name: 'write_file', title: 'Write a file', kind: 'edit', rawInput: { path: 'note.txt' }, rawOutput: 'TEST-PRIVATE-TOOL-LOG' },
        options: [
          { kind: 'allow_always', optionId: 'persist', name: 'Allow always' },
          ...(text === 'persistent option only' ? [] : [{ kind: 'allow_once', optionId: 'once', name: 'Allow once' }]),
          { kind: 'reject_once', optionId: 'deny', name: 'Deny' },
        ],
      } })
      continue
    }
    if (text === 'question' || text.endsWith('\nmultiple answers')) {
      question = 'question-rpc'
      const strategy = text === 'question' ? { type: 'string', enum: ['careful', 'quick'] }
        : { type: 'array', minItems: 2, items: { type: 'string', enum: ['careful', 'quick'] } }
      send({ method: 'elicitation/create', id: question, params: {
        sessionId, mode: 'form', message: 'Choose an approach',
        requestedSchema: { type: 'object', required: ['strategy'], properties: { strategy } },
      } })
      continue
    }
    const first = packet(update('中文🙂'))
    const firstBytes = Buffer.from(first)
    const cut = firstBytes.indexOf(Buffer.from('🙂')) + 1
    process.stdout.write(firstBytes.subarray(0, cut))
    process.stdout.write(firstBytes.subarray(cut))
    process.stdout.write([
      update('foreign session text', 'agent_message_chunk', 'foreign-session'),
      update('hidden thought', 'agent_thought_chunk'),
      update(` turn ${turn}`), reply(id, { stopReason: 'end_turn' }), update('late notification'),
    ].map(packet).join(''))
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined)
    assert.deepEqual(params, { sessionId })
  } else if (id === permission) {
    assert.equal(error, undefined)
    assert.notEqual(result.outcome.optionId, 'persist')
    permission = undefined
    send(reply(prompt.id, { stopReason: result.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn' }))
  } else if (id === question) {
    assert.equal(error, undefined)
    const strategy = prompt.params.prompt[0].text === 'question' ? 'careful' : ['careful', 'quick']
    assert.deepEqual(result, { action: 'accept', content: { strategy } })
    question = undefined
    send(reply(prompt.id, { stopReason: 'end_turn' }))
  } else assert.fail('unexpected request')
}
