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
    this.actives = new Map()
    this.loadedSessions = new Set()
    this.preparing = new Map()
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
    const result = await this.prepareSession(sessionId, this.cwd)
    this.boundSession = result.session_id
    return result
  }

  async bindSession(sessionId, cwd) {
    if (this.actives.size > 0 || this.preparing.size > 0) throw fail('runtime-has-active-tasks')
    this.checkWorkspace(cwd)
    if (sessionId !== null) requireText(sessionId, 'session-id', 256)
    const result = await this.prepareSession(sessionId, this.cwd)
    this.boundSession = result.session_id
    return result
  }

  async listSessions(cwd = this.cwd) {
    if (this.stopped) throw fail('antigravity-acp-unavailable')
    const client = await this.connect()
    if (!object(client.capabilities?.list)) return { sessions: [], truncated: false }
    const targetCwd = resolve(cwd)
    const sessions = new Map()
    const cursors = new Set()
    let cursor
    for (let page = 0; page < 4; page++) {
      const result = await client.request('session/list', { cwd: targetCwd, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(result?.sessions)) throw fail('antigravity-invalid-session-list')
      for (const session of result.sessions) {
        if (typeof session?.sessionId !== 'string' || !session.sessionId.trim()) continue
        const sessionCwd = typeof session.cwd === 'string' && isAbsolute(session.cwd) ? resolve(session.cwd) : targetCwd
        sessions.set(session.sessionId, {
          session_id: session.sessionId,
          title: typeof session.title === 'string' && session.title.trim() ? session.title.trim().slice(0, 256) : null,
          cwd: sessionCwd,
          last_active_at: typeof session.updatedAt === 'string' ? session.updatedAt
            : typeof session.lastActiveAt === 'string' ? session.lastActiveAt : null,
          status: this.actives.has(session.sessionId) ? 'running' : 'idle',
        })
      }
      cursor = result.nextCursor
      if (cursor == null) return { sessions: [...sessions.values()], truncated: false }
      if (typeof cursor !== 'string' || cursors.has(cursor)) break
      cursors.add(cursor)
    }
    return { sessions: [...sessions.values()], truncated: true }
  }

  async prepareSession(sessionId, targetCwd = this.cwd) {
    if (this.stopped) throw fail('antigravity-acp-unavailable')
    const resolvedCwd = resolve(targetCwd)
    const cwdKey = pathKey(resolvedCwd)
    if (sessionId !== null && this.loadedSessions.has(sessionId) && this.client && !this.client.closed) {
      const pin = this.get(sessions, this.sessionPins, sessionId)
      if (!pin || pin.cwd === cwdKey) return { session_id: sessionId }
      throw fail('antigravity-workspace-mismatch')
    }
    const prepKey = sessionId === null ? '__new__' : sessionId
    const existing = this.preparing.get(prepKey)
    if (existing) {
      if (existing.cwdKey === cwdKey) return existing.operation
      throw fail('antigravity-workspace-mismatch')
    }
    const operation = this.openSession(sessionId, resolvedCwd)
    this.preparing.set(prepKey, { sessionId, cwdKey, operation })
    try { return await operation }
    finally { this.preparing.delete(prepKey) }
  }

  async connect() {
    if (this.client && !this.client.closed) return this.client
    await this.client?.close()
    this.loadedSessions.clear()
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

  async openSession(sessionId, targetCwd = this.cwd) {
    const resolvedCwd = resolve(targetCwd)
    const cwdKey = pathKey(resolvedCwd)
    const client = await this.connect()
    const params = { cwd: resolvedCwd, mcpServers: [] }
    if (sessionId === null) {
      this.checkWorkspace(resolvedCwd)
      const result = await client.request('session/new', params)
      sessionId = requireText(result?.sessionId, 'session-id', 256)
    } else {
      if (!object(client.capabilities?.resume)) throw fail('antigravity-session-resume-unavailable')
      const pin = this.get(sessions, this.sessionPins, sessionId)
      if (pin) {
        if (pin.cwd !== cwdKey) throw fail('antigravity-workspace-mismatch')
      } else await this.verifySessionWorkspace(client, sessionId, resolvedCwd)
      const result = await client.request('session/resume', { sessionId, ...params })
      if (!object(result) || (Object.hasOwn(result, 'sessionId') && result.sessionId !== sessionId)) throw fail('session-mismatch')
    }
    if (client.closed) throw fail('antigravity-acp-unavailable')
    this.put(sessions, this.sessionPins, { id: sessionId, cwd: cwdKey })
    this.loadedSessions.add(sessionId)
    return { session_id: sessionId }
  }

  async verifySessionWorkspace(client, sessionId, targetCwd = this.cwd) {
    if (!object(client.capabilities?.list)) throw fail('antigravity-session-list-unavailable')
    const resolvedCwd = resolve(targetCwd)
    const cwdKey = pathKey(resolvedCwd)
    const cursors = new Set()
    let cursor
    do {
      const result = await client.request('session/list', { cwd: resolvedCwd, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(result?.sessions)) throw fail('antigravity-invalid-session-list')
      const session = result.sessions.find(value => value?.sessionId === sessionId)
      if (session) {
        if (typeof session.cwd !== 'string' || !isAbsolute(session.cwd) || pathKey(session.cwd) !== cwdKey) throw fail('antigravity-workspace-mismatch')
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
    const expectedWorkspace = task.cwd ? pathKey(task.cwd) : this.workspace
    const workspaceMatches = task.target_session_id
      ? (!task.cwd || evidence?.cwd === expectedWorkspace)
      : evidence?.cwd === this.workspace
    if (owns(evidence, task) && workspaceMatches && TERMINAL.has(evidence.result?.status)) return evidence.result
    return null
  }

  async run(task, hooks = {}) {
    const previous = this.submission(task)
    if (previous) {
      const result = await this.reconcile(task)
      if (result) return result
      throw fail('antigravity-submission-unknown')
    }
    const isDynamic = Boolean(task.target_session_id)
    if (!isDynamic && (!this.boundSession || task.session_id !== this.boundSession)) throw fail('desktop-session-not-bound')
    if (this.actives.has(task.session_id)) throw fail('runtime-has-active-tasks')
    const text = requireText(task.prompt, 'prompt', MAX_FRAME)
    const pin = this.get(sessions, this.sessionPins, task.session_id)
    const targetCwd = task.cwd ? resolve(task.cwd) : (isDynamic && pin?.cwd ? pin.cwd : this.cwd)
    const targetWorkspace = pathKey(targetCwd)
    const identity = { id: taskKey(task), task_id: task.id, attempt_id: task.attempt_id,
      binding_version: task.binding_version, session_id: task.session_id, cwd: targetWorkspace }
    const active = { identity, hooks, answer: '', interactions: new Map() }
    this.actives.set(task.session_id, active)
    try {
      if (!isDynamic) this.checkWorkspace(targetCwd)
      await this.prepareSession(task.session_id, targetCwd)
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
      if (this.actives.size <= 1) await active.client.close()
      throw fail('antigravity-submission-unknown')
    } finally {
      this.actives.delete(task.session_id)
      for (const [id, interaction] of active.interactions) {
        if (active.client && !active.client.closed) {
          try { active.client.respond(interaction.rpcId, interaction.cancelled) } catch {}
        }
        active.hooks.resolved?.(id)
      }
    }
  }

  // ACP v1 correlates a prompt's terminal response by JSON-RPC request ID.
  onSend(client, message) {
    if (message.method !== 'session/prompt') return
    const active = this.actives.get(message.params?.sessionId)
    if (!active || active.client !== client) return
    const evidence = { ...active.identity, native_turn_id: message.id }
    this.put(prompts, this.submissions, evidence)
    active.evidence = evidence
    active.receiving = true
    return () => active.hooks.started?.(message.id)
  }

  onMessage(client, message) {
    const { method, id, params } = message
    if (method === undefined) {
      for (const candidate of this.actives.values()) {
        if (candidate.client === client && candidate.receiving && candidate.evidence?.native_turn_id === id) {
          candidate.receiving = false
          break
        }
      }
      return
    }
    const candidate = params?.sessionId ? this.actives.get(params.sessionId) : null
    const active = candidate?.client === client && candidate.receiving ? candidate : null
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
    const active = this.actives.get(task.session_id)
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
    const active = this.actives.get(task.session_id)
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
