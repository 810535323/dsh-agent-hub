import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { MAX_FRAME, PROTOCOL_VERSION, TERMINAL } from '../../protocol.js'
import { fail, requireText, safeError } from '../../util.js'
import { AntigravityAcp, object } from './antigravity-acp.js'
import { form, permission } from './antigravity-interactions.js'

const sessions = 'antigravity_sessions'
const prompts = 'antigravity_prompts'
const answerLimit = 32768
const stopReasons = new Map([
  ['end_turn', { status: 'completed' }],
  ['cancelled', { status: 'cancelled' }],
  ['max_tokens', { status: 'failed', reason: 'antigravity-max-tokens' }],
  ['max_turn_requests', { status: 'failed', reason: 'antigravity-max-turn-requests' }],
  ['refusal', { status: 'failed', reason: 'antigravity-refusal' }],
])
const taskKey = task => JSON.stringify([task.id, task.attempt_id])

function pathKey(path) {
  let value = resolve(path)
  try { value = realpathSync.native(value) } catch {}
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function owns(evidence, task) {
  return evidence?.task_id === task.id && evidence.attempt_id === task.attempt_id &&
    evidence.binding_version === task.binding_version && evidence.session_id === task.session_id &&
    (!task.native_turn_id || task.native_turn_id === evidence.native_turn_id)
}

export class AntigravityAdapter {
  constructor({ cwd = process.cwd(), bin = 'agy', spawnProcess, requestTimeout = 30000, promptTimeout = 86400000 } = {}) {
    this.cwd = resolve(cwd)
    this.workspace = pathKey(this.cwd)
    this.options = { cwd: this.cwd, bin, spawnProcess, timeout: requestTimeout }
    this.promptTimeout = promptTimeout
    this.sessionPins = new Map()
    this.submissions = new Map()
  }

  setStore(store) { this.store = store }

  get(bucket, memory, id) { return this.store ? this.store.get(bucket, id) : memory.get(id) }

  put(bucket, memory, value) {
    if (this.store) this.store.put(bucket, value)
    else memory.set(value.id, value)
  }

  checkWorkspace(cwd) {
    if (pathKey(cwd ?? this.cwd) !== this.workspace) throw fail('antigravity-workspace-mismatch')
  }

  async ensure(binding, cwd) {
    if (!binding?.session_id) throw fail('desktop-session-not-bound')
    this.checkWorkspace(cwd)
    const sessionId = requireText(binding.session_id, 'session-id', 256)
    if (this.boundSession && this.boundSession !== sessionId) throw fail('session-mismatch')
    return this.prepareSession(sessionId)
  }

  async bindSession(sessionId, cwd) {
    if (this.active || this.preparing) throw fail('runtime-has-active-tasks')
    this.checkWorkspace(cwd)
    if (sessionId !== null) requireText(sessionId, 'session-id', 256)
    return this.prepareSession(sessionId)
  }

  async prepareSession(sessionId) {
    if (this.stopped) throw fail('antigravity-acp-unavailable')
    if (sessionId !== null && this.client?.sessionId === sessionId && !this.client.closed) return { session_id: sessionId }
    if (this.preparing) {
      if (sessionId === this.preparing.sessionId) return this.preparing.operation
      throw fail('runtime-has-active-tasks')
    }
    const operation = this.openSession(sessionId)
    this.preparing = { sessionId, operation }
    try { return await operation }
    finally { this.preparing = null }
  }

  async connect() {
    if (this.client && !this.client.closed) return this.client
    await this.client?.close()
    if (this.stopped) throw fail('antigravity-acp-unavailable')
    const client = new AntigravityAcp({ ...this.options,
      onSend: (connection, message) => this.onSend(connection, message),
      onMessage: (connection, message) => this.onMessage(connection, message),
    })
    this.client = client
    try {
      const response = await client.request('initialize', {
        protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'dsh-agent-hub', title: 'DSH Agent Hub', version: PROTOCOL_VERSION },
      })
      if (response?.protocolVersion !== 1) throw fail('antigravity-acp-version')
      client.capabilities = response.agentCapabilities?.sessionCapabilities
      return client
    } catch (error) {
      await client.close()
      throw error
    }
  }

  async openSession(sessionId) {
    this.checkWorkspace(this.cwd)
    const client = await this.connect()
    const params = { cwd: this.cwd, mcpServers: [] }
    if (sessionId === null) {
      const result = await client.request('session/new', params)
      sessionId = requireText(result?.sessionId, 'session-id', 256)
    } else {
      if (!object(client.capabilities?.resume)) throw fail('antigravity-session-resume-unavailable')
      const pin = this.get(sessions, this.sessionPins, sessionId)
      if (pin) {
        if (pin.cwd !== this.workspace) throw fail('antigravity-workspace-mismatch')
      } else await this.verifySessionWorkspace(client, sessionId)
      const result = await client.request('session/resume', { sessionId, ...params })
      if (!object(result) || (Object.hasOwn(result, 'sessionId') && result.sessionId !== sessionId)) throw fail('session-mismatch')
    }
    if (client.closed) throw fail('antigravity-acp-unavailable')
    this.put(sessions, this.sessionPins, { id: sessionId, cwd: this.workspace })
    client.sessionId = sessionId
    this.boundSession = sessionId
    return { session_id: sessionId }
  }

  async verifySessionWorkspace(client, sessionId) {
    if (!object(client.capabilities?.list)) throw fail('antigravity-session-list-unavailable')
    const cursors = new Set()
    let cursor
    do {
      const result = await client.request('session/list', { cwd: this.cwd, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(result?.sessions)) throw fail('antigravity-invalid-session-list')
      const session = result.sessions.find(value => value?.sessionId === sessionId)
      if (session) {
        if (typeof session.cwd !== 'string' || !isAbsolute(session.cwd) || pathKey(session.cwd) !== this.workspace) throw fail('antigravity-workspace-mismatch')
        return
      }
      cursor = result.nextCursor
      if (cursor != null && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 1000)) throw fail('antigravity-invalid-session-list')
      cursors.add(cursor)
    } while (cursor)
    throw fail('antigravity-session-unavailable')
  }

  submission(task) { return this.get(prompts, this.submissions, taskKey(task)) }

  async reconcile(task) {
    const evidence = this.submission(task)
    if (this.store && !evidence && task.reason === 'worker-restarted' && !task.native_turn_id) {
      return { status: 'interrupted', reason: 'worker-restarted-before-start' }
    }
    if (owns(evidence, task) && evidence.cwd === this.workspace && TERMINAL.has(evidence.result?.status)) return evidence.result
    return null
  }

  async run(task, hooks = {}) {
    const previous = this.submission(task)
    if (previous) {
      const result = await this.reconcile(task)
      if (result) return result
      throw fail('antigravity-submission-unknown')
    }
    if (!this.boundSession || task.session_id !== this.boundSession) throw fail('desktop-session-not-bound')
    if (this.active || (this.preparing && this.preparing.sessionId !== task.session_id)) throw fail('runtime-has-active-tasks')
    const text = requireText(task.prompt, 'prompt', MAX_FRAME)
    const identity = { id: taskKey(task), task_id: task.id, attempt_id: task.attempt_id,
      binding_version: task.binding_version, session_id: task.session_id, cwd: this.workspace }
    const active = { identity, hooks, answer: '', interactions: new Map() }
    this.active = active
    try {
      this.checkWorkspace(this.cwd)
      await this.prepareSession(task.session_id)
      if (active.cancelled) return { status: 'cancelled', answer: '' }
      active.client = this.client
      const outcome = await active.client.request('session/prompt', {
        sessionId: task.session_id, prompt: [{ type: 'text', text }],
      }, this.promptTimeout)
      const terminal = stopReasons.get(outcome?.stopReason)
      if (!terminal) throw fail('antigravity-invalid-prompt-response')
      const result = { ...terminal, answer: active.answer }
      this.put(prompts, this.submissions, { ...active.evidence, result })
      return result
    } catch (error) {
      if (!active.evidence) return { status: active.cancelled ? 'cancelled' : 'failed', reason: safeError(error), answer: '' }
      await active.client.close()
      throw fail('antigravity-submission-unknown')
    } finally {
      this.active = null
      for (const [id, interaction] of active.interactions) {
        if (!active.client.closed) {
          try { active.client.respond(interaction.rpcId, interaction.cancelled) } catch {}
        }
        active.hooks.resolved?.(id)
      }
    }
  }

  // ACP v1 correlates a prompt's terminal response by JSON-RPC request ID.
  onSend(client, message) {
    const active = this.active
    if (message.method !== 'session/prompt' || active?.client !== client) return
    const evidence = { ...active.identity, native_turn_id: message.id }
    this.put(prompts, this.submissions, evidence)
    active.evidence = evidence
    active.receiving = true
    return () => active.hooks.started?.(message.id)
  }

  onMessage(client, message) {
    const active = this.active?.client === client && this.active.receiving ? this.active : null
    const { method, id, params } = message
    if (method === undefined) {
      if (active && id === active.evidence.native_turn_id) active.receiving = false
      return
    }
    const current = active && params?.sessionId === active.identity.session_id
    if (!Object.hasOwn(message, 'id')) {
      if (current && method === 'session/update' && params.update?.sessionUpdate === 'agent_message_chunk') {
        const content = params.update.content
        if (content?.type === 'text' && typeof content.text === 'string') active.answer += content.text.slice(0, answerLimit - active.answer.length)
      }
      return
    }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return
    if (method !== 'session/request_permission' && method !== 'elicitation/create') {
      client.reject(id, -32601, 'Method not found')
      return
    }
    if (active && Array.from(active.interactions.values()).some(interaction => interaction.rpcId === id)) return
    const isPermission = method === 'session/request_permission'
    const interaction = current && !active.cancelled && (isPermission ? permission(params) : form(params))
    if (!interaction || !active.hooks.interaction) {
      client.respond(id, isPermission ? { outcome: { outcome: 'cancelled' } } : { action: current ? 'decline' : 'cancel' })
      return
    }
    const interactionId = randomUUID()
    active.interactions.set(interactionId, { ...interaction, rpcId: id })
    active.hooks.interaction({ kind: interaction.kind, interaction_id: interactionId, ...interaction.details })
  }

  async decision(task, interaction, answer) {
    const active = this.active
    const id = interaction.native_id
    const pending = active?.interactions.get(id)
    if (!pending || !active.receiving || active.cancelled || !owns(active.evidence, task)) throw fail('interaction-not-pending')
    this.respond(active, id, pending.answer(answer))
  }

  respond(active, id, result) {
    const interaction = active.interactions.get(id)
    active.client.respond(interaction.rpcId, result)
    active.interactions.delete(id)
    active.hooks.resolved?.(id)
  }

  async cancel(task) {
    const active = this.active
    if (!active || !owns(active.evidence || active.identity, task) || (active.evidence && !active.receiving)) throw fail('unknown-native-turn')
    if (active.cancelled) return
    if (active.evidence) active.client.notify('session/cancel', { sessionId: active.identity.session_id })
    active.cancelled = true
    for (const [id, interaction] of active.interactions) this.respond(active, id, interaction.cancelled)
  }

  async close() {
    this.stopped = true
    await this.client?.close()
  }
}
