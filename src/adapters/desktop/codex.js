import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, toNamespacedPath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fail, requireText, safeError } from '../../util.js'
import { CodexRpc } from './codex-rpc.js'

const LEDGER = 'codex_app_server_turns'
const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
const FILE_APPROVAL = 'item/fileChange/requestApproval'
const QUESTION = 'item/tool/requestUserInput'
const MAX_ANSWER = 32768
const MAX_PROMPT = 256 * 1024
const NEW_THREAD_TITLE = 'DSH Codex worker'

function workspace(path, code = 'invalid-codex-workspace') {
  try {
    if (!isAbsolute(path)) throw fail(code)
    const directory = realpathSync.native(path)
    if (!statSync(directory).isDirectory()) throw fail(code)
    return directory
  } catch { throw fail(code) }
}

function sameWorkspace(left, right) {
  return process.platform === 'win32'
    ? toNamespacedPath(left).toLowerCase() === toNamespacedPath(right).toLowerCase()
    : left === right
}

function verifyThread(thread, id, cwd) {
  requireText(thread?.id, 'codex-session-id', 256)
  if (id && thread.id !== id) throw fail('codex-session-mismatch')
  if (!sameWorkspace(workspace(thread.cwd, 'codex-session-workspace-mismatch'), cwd)) throw fail('codex-session-workspace-mismatch')
  if (thread.ephemeral !== false || thread.canAcceptDirectInput === false) throw fail('codex-session-not-writable')
  return thread
}

function verifyIdle(thread, allowUnloaded = false) {
  const status = thread.status?.type
  if (status === 'active') throw fail('codex-session-busy')
  if (status !== 'idle' && !(allowUnloaded && status === 'notLoaded')) throw fail('codex-session-unavailable')
}

function threadTitle(thread) {
  return typeof thread.name === 'string' ? thread.name.trim().slice(0, 256) || null : null
}

function threadMetadata(thread, id, expectedCwd) {
  const cwd = workspace(thread?.cwd, 'codex-session-workspace-mismatch')
  verifyThread(thread, id, expectedCwd ? workspace(expectedCwd, 'codex-session-workspace-mismatch') : cwd)
  verifyIdle(thread, true)
  return { session_id: thread.id, title: threadTitle(thread), cwd }
}

function matchesTask(record, task) {
  return record?.id === task.id && record.attempt_id === task.attempt_id && record.binding_version === task.binding_version &&
    record.session_id === task.session_id && (!task.native_turn_id || task.native_turn_id === record.native_turn_id)
}

function finalText(item) {
  if (item?.type === 'agentMessage' && item.phase === 'final_answer' && typeof item.text === 'string') return item.text.slice(0, MAX_ANSWER)
}

function terminalValue(turn, record, streamedText = '') {
  if (turn.status === 'interrupted') return { status: record.cancel_requested ? 'cancelled' : 'interrupted', reason: 'codex-turn-interrupted' }
  if (turn.status === 'failed') return { status: 'failed', reason: 'codex-turn-failed' }
  if (turn.status !== 'completed') return null
  let answer = streamedText
  for (const item of turn.items || []) answer = finalText(item) ?? answer
  return answer.trim() ? { status: 'completed', answer } : { status: 'failed', reason: 'codex-final-answer-unavailable' }
}

function validText(value, max) {
  return typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= max
}

function approvalArguments(method, params, item) {
  const reason = typeof params.reason === 'string' ? params.reason.slice(0, 1024) : undefined
  if (method === COMMAND_APPROVAL) {
    const command = params.command ?? item?.command
    const cwd = params.cwd ?? item?.cwd
    if (params.additionalPermissions != null || params.networkApprovalContext != null ||
        (params.availableDecisions != null && (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes('accept'))) ||
        !validText(command, 7000) || !validText(cwd, 1000)) return null
    return { command, cwd, reason }
  }
  if (params.grantRoot != null || !item?.paths?.length) return null
  return { paths: item.paths, reason }
}

function questionsFor(questions) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 5) return null
  const ids = new Set()
  const visible = []
  for (const question of questions) {
    if (question?.isSecret || !validText(question?.id, 100) || ids.has(question.id) || !validText(question.question, 3000)) return null
    const options = question.options ?? []
    if (!Array.isArray(options) || options.length > 10 || options.some((option) => !validText(option?.label, 300))) return null
    ids.add(question.id)
    visible.push({ id: question.id, question: question.question, options: options.map(({ label, description }) => ({ label, description: typeof description === 'string' ? description.slice(0, 1000) : '' })) })
  }
  return visible
}

function questionResponse(nativeQuestions, answer) {
  if (!Array.isArray(answer?.answers) || answer.answers.length !== nativeQuestions.length) throw fail('invalid-answer')
  const values = nativeQuestions.map((question) => {
    const matches = answer.answers.filter((entry) => entry?.id === question.id)
    if (matches.length !== 1) throw fail('invalid-answer')
    const { selected, custom } = matches[0]
    if (Array.isArray(selected) && selected.length === 1 && custom === undefined && question.options?.some((option) => option.label === selected[0])) return [question.id, { answers: [selected[0]] }]
    if ((selected === undefined || Array.isArray(selected) && selected.length === 0) && (question.isOther || !question.options?.length) && validText(custom, 3000)) return [question.id, { answers: [custom] }]
    throw fail('invalid-answer')
  })
  return { answers: Object.fromEntries(values) }
}

export class CodexAdapter {
  constructor({ cwd, bin = 'codex', spawnProcess = spawn, timeoutMs = 15000, turnTimeoutMs = 24 * 60 * 60 * 1000, maxLineBytes = 8 * 1024 * 1024 } = {}) {
    this.cwd = cwd
    this.bin = bin
    this.spawnProcess = spawnProcess
    this.timeoutMs = timeoutMs
    this.turnTimeoutMs = turnTimeoutMs
    this.maxLineBytes = maxLineBytes
    this.actives = new Map()
    this.loadedIds = new Set()
  }

  setStore(store) { this.store = store }

  async connect(cwd) {
    if (this.closed) throw fail('codex-adapter-closed')
    if (this.connection) return this.connection.ready
    let child
    try {
      child = this.spawnProcess(this.bin, ['app-server', '--listen', 'stdio://'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch { throw fail('codex-app-server-unavailable') }
    const client = new CodexRpc(child, {
      timeoutMs: this.timeoutMs, maxLineBytes: this.maxLineBytes,
      receive: (message, bytes) => this.receive(client, message, bytes),
      disconnect: (error) => {
        if (this.connection === client) { this.connection = null; this.loadedIds.clear() }
        for (const active of this.actives.values()) {
          if (active.client === client) active.done.reject(error)
        }
      },
    })
    this.connection = client
    client.ready = (async () => {
      try {
        await client.request('initialize', { clientInfo: { name: 'dsh_agent_hub', version: '5.0.0' }, capabilities: {
          experimentalApi: true,
          optOutNotificationMethods: ['item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta'],
        } })
        await client.send({ method: 'initialized', params: {} })
        return client
      } catch (error) { client.stop(error); throw error }
    })()
    return client.ready
  }

  async ensure(binding, cwd = this.cwd) {
    if (!binding?.session_id) throw fail('desktop-session-not-bound')
    return this.bindSession(binding.session_id, cwd)
  }

  async listSessions() {
    const client = await this.connect(this.cwd)
    const sessions = new Map()
    const cursors = new Set()
    let cursor
    for (let page = 0; page < 4; page++) {
      const result = await client.request('thread/list', {
        cursor, limit: 25, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'appServer'],
        modelProviders: [], archived: false, useStateDbOnly: true,
      })
      if (!Array.isArray(result?.data) || result.data.length > 25) throw fail('codex-app-server-invalid-frame')
      for (const thread of result.data) {
        try {
          const entry = threadMetadata(thread)
          sessions.set(entry.session_id, entry)
        } catch { /* Skip threads that are busy, read-only or have no local workspace. */ }
      }
      cursor = result.nextCursor
      if (cursor == null) return { sessions: [...sessions.values()], truncated: false }
      requireText(cursor, 'codex-session-list-cursor', 4096)
      if (cursors.has(cursor)) break
      cursors.add(cursor)
    }
    return { sessions: [...sessions.values()], truncated: true }
  }

  async inspectSession(id, cwd) {
    requireText(id, 'codex-session-id', 256)
    const client = await this.connect(this.cwd)
    const result = await client.request('thread/read', { threadId: id, includeTurns: false })
    return threadMetadata(result?.thread, id, cwd)
  }

  async bindSession(id, cwd = this.cwd) {
    if (this.actives.size > 0 || this.preparing) throw fail('codex-session-busy')
    if (id !== null) requireText(id, 'codex-session-id', 256)
    const directory = workspace(cwd)
    if (this.cwd && !sameWorkspace(directory, workspace(this.cwd))) throw fail('codex-session-workspace-mismatch')
    this.preparing = true
    try {
      const { thread } = await this.load(id, directory, { unsubscribeOthers: true })
      this.binding = { id: thread.id, directory, title: id === null ? NEW_THREAD_TITLE : threadTitle(thread) }
      return { session_id: thread.id }
    } finally { this.preparing = false }
  }

  async load(id, cwd, { unsubscribeOthers = false } = {}) {
    const connectCwd = cwd || this.cwd || process.cwd()
    const client = await this.connect(connectCwd)
    let thread
    let resolvedCwd = cwd
    if (id === null) {
      const result = await client.request('thread/start', { cwd: resolvedCwd, ephemeral: false })
      thread = verifyThread(result?.thread, null, resolvedCwd)
      verifyIdle(thread)
      await client.request('thread/name/set', { threadId: thread.id, name: NEW_THREAD_TITLE })
    } else {
      const result = await client.request('thread/read', { threadId: id })
      if (!resolvedCwd) resolvedCwd = workspace(result?.thread?.cwd, 'codex-session-workspace-mismatch')
      thread = verifyThread(result?.thread, id, resolvedCwd)
      verifyIdle(thread, true)
      if (!this.loadedIds.has(id) || thread.status.type !== 'idle') {
        // Never override cwd on resume. The persisted project must match on both responses.
        const resumed = await client.request('thread/resume', { threadId: id, excludeTurns: true })
        thread = verifyThread(resumed?.thread, id, resolvedCwd)
        verifyIdle(thread)
      }
    }
    if (unsubscribeOthers) {
      for (const previous of [...this.loadedIds]) {
        if (previous !== thread.id && !this.actives.has(previous)) {
          try { await client.request('thread/unsubscribe', { threadId: previous }) }
          catch (error) { client.stop(error); throw error }
          this.loadedIds.delete(previous)
        }
      }
    }
    if (client.closed) throw client.closed
    this.loadedIds.add(thread.id)
    return { client, thread, cwd: resolvedCwd }
  }

  async run(task, hooks = {}) {
    if (this.actives.has(task.session_id) || this.preparing) return { status: 'failed', reason: 'codex-session-busy' }
    const isDynamic = Boolean(task.target_session_id)
    if (!isDynamic && (!this.binding || this.binding.id !== task.session_id)) return { status: 'failed', reason: 'desktop-session-not-bound' }
    if (!this.store) return { status: 'failed', reason: 'codex-ledger-unavailable' }
    const existing = this.store.get(LEDGER, task.id)
    if (existing) {
      if (!matchesTask(existing, task)) throw fail('codex-submission-mismatch')
      if (existing.result) return existing.result
      throw fail('codex-submission-unconfirmed')
    }
    const active = {
      task, hooks, ready: Promise.withResolvers(), done: Promise.withResolvers(),
      early: [], earlyBytes: 0, items: new Map(), interactions: new Map(), answer: '',
    }
    active.ready.promise.catch(() => {})
    active.done.promise.catch(() => {})
    this.actives.set(task.session_id, active)
    try {
      requireText(task.prompt, 'prompt', MAX_PROMPT)
      const requestedCwd = task.cwd ? workspace(task.cwd) : (!isDynamic ? this.binding.directory : (this.binding?.id === task.session_id ? this.binding.directory : null))
      const { client, cwd: resolvedCwd } = await this.load(task.session_id, requestedCwd)
      active.client = client
      active.record = this.store.put(LEDGER, {
        id: task.id, session_id: task.session_id, attempt_id: task.attempt_id, binding_version: task.binding_version, cwd: resolvedCwd,
      })
      await client.request('turn/start', {
        threadId: task.session_id, input: [{ type: 'text', text: task.prompt, text_elements: [] }],
      }, (value) => this.confirmTurn(active, value))
      return await active.done.promise
    } catch (error) {
      active.ready.reject(error)
      if (!active.record) return { status: 'failed', reason: safeError(error) }
      throw error
    } finally {
      clearTimeout(active.timer)
      this.actives.delete(task.session_id)
      // Release writer lock for dynamically routed non-default threads so external desktop apps stay unblocked.
      if (isDynamic && this.binding?.id !== task.session_id && active.client && !active.client.closed && this.loadedIds.has(task.session_id)) {
        await this.releaseThread(active.client, task.session_id)
      }
    }
  }

  async releaseThread(client, threadId) {
    this.loadedIds.delete(threadId)
    if (client.closed) return
    try { await client.request('thread/unsubscribe', { threadId }) }
    catch {}
  }

  confirmTurn(active, value) {
    const turnId = requireText(value?.turn?.id, 'codex-turn-id', 256)
    if (value.turn.status !== 'inProgress') throw fail('codex-turn-start-unconfirmed')
    active.record = this.store.put(LEDGER, { ...active.record, native_turn_id: turnId })
    active.timer = setTimeout(() => active.client.stop(fail('codex-turn-timeout')), this.turnTimeoutMs)
    active.timer.unref()
    active.hooks.started?.(turnId)
    active.ready.resolve(turnId)
    for (const message of active.early) this.receive(active.client, message, 0)
    active.early = []
  }

  receive(client, message, bytes) {
    const { method, params, id } = message
    const request = typeof id === 'string' || Number.isSafeInteger(id)
    if (method === 'thread/closed' && params?.threadId) this.loadedIds.delete(params.threadId)
    if (method === 'serverRequest/resolved') {
      const target = (params?.threadId && this.actives.get(params.threadId)) ||
        [...this.actives.values()].find((candidate) => candidate.client === client && candidate.interactions.has(params?.requestId))
      if (target) this.resolveInteraction(target, params.requestId)
      return
    }
    const active = params?.threadId ? this.actives.get(params.threadId) : null
    if (!active?.record || active.client !== client || active.record.result || params?.threadId !== active.task.session_id) {
      if (request) this.deny(client, message)
      return
    }
    if (method === 'thread/closed') {
      active.done.reject(fail('codex-session-closed'))
      return
    }
    const turnId = method === 'turn/completed' ? params.turn?.id : params.turnId
    if (turnId && !active.record.native_turn_id && (request || ['item/started', 'item/completed', 'turn/completed'].includes(method))) {
      active.earlyBytes += bytes
      if (active.early.length >= 32 || active.earlyBytes > 1024 * 1024) throw fail('codex-turn-start-unconfirmed')
      active.early.push(message)
      return
    }
    if (!turnId || turnId !== active.record.native_turn_id) {
      if (request) this.deny(client, message)
      return
    }
    if (request) return this.interaction(active, message)
    if (method === 'item/started') this.rememberItem(active, params.item)
    if (method === 'item/completed') {
      active.items.delete(params.item?.id)
      active.answer = finalText(params.item) ?? active.answer
    }
    if (method === 'turn/completed') {
      const result = terminalValue(params.turn, active.record, active.answer)
      if (!result) throw fail('codex-turn-completion-unconfirmed')
      active.record = this.store.put(LEDGER, { ...active.record, result })
      for (const requestId of active.interactions.keys()) this.resolveInteraction(active, requestId)
      active.done.resolve(result)
    }
  }

  rememberItem(active, item) {
    if (!validText(item?.id, 256) || active.items.size >= 32) return
    if (item.type === 'commandExecution') {
      if (validText(item.command, 7000) && validText(item.cwd, 1000)) active.items.set(item.id, { command: item.command, cwd: item.cwd })
    } else if (item.type === 'fileChange' && Array.isArray(item.changes) && item.changes.length <= 30 && item.changes.every((change) => validText(change?.path, 400))) {
      active.items.set(item.id, { paths: item.changes.map((change) => change.path) })
    }
  }

  interaction(active, message) {
    const { method, id, params } = message
    if (active.interactions.has(id)) return
    let value
    if (method === COMMAND_APPROVAL || method === FILE_APPROVAL) {
      const args = approvalArguments(method, params, active.items.get(params.itemId))
      if (args && Buffer.byteLength(JSON.stringify(args)) <= 12000) value = { kind: 'approval', tool_name: method === COMMAND_APPROVAL ? 'Codex command execution' : 'Codex file change', arguments: args }
    } else if (method === QUESTION) {
      const questions = questionsFor(params.questions)
      if (questions) value = { kind: 'question', questions }
    }
    if (!value || !active.hooks.interaction || active.interactions.size >= 16) return this.deny(active.client, message)
    const interaction_id = randomUUID()
    active.interactions.set(id, { id, interaction_id, method, questions: params.questions, completion: Promise.withResolvers() })
    active.hooks.interaction({ ...value, interaction_id })
  }

  deny(client, { id, method }) {
    const reply = method === COMMAND_APPROVAL || method === FILE_APPROVAL
      ? { id, result: { decision: 'decline' } }
      : { id, error: { code: -32601, message: 'Request unavailable in this client' } }
    void client.send(reply).catch((error) => client.stop(error))
  }

  resolveInteraction(active, id) {
    const pending = active.interactions.get(id)
    if (!pending) return
    active.interactions.delete(id)
    active.hooks.resolved?.(pending.interaction_id)
    pending.completion.resolve()
  }

  async decision(task, interaction, answer) {
    const active = this.actives.get(task.session_id)
    if (!active || !matchesTask(active.record, task)) throw fail('codex-interaction-unavailable')
    const nativeId = interaction.native_id ?? interaction.interaction_id
    const pending = [...active.interactions.values()].find((candidate) => candidate.interaction_id === nativeId)
    if (!pending) throw fail('codex-interaction-unavailable')
    let result
    if (pending.method === QUESTION) {
      result = questionResponse(pending.questions, answer)
    } else {
      if (!['allowed-once', 'rejected'].includes(answer)) throw fail('invalid-decision')
      result = { decision: answer === 'allowed-once' ? 'accept' : 'decline' }
    }
    if (pending.sent) throw fail('codex-interaction-already-answered')
    pending.sent = true
    try { await active.client.send({ id: pending.id, result }) }
    catch (error) { active.client.stop(error); throw error }
    await Promise.race([pending.completion.promise, active.done.promise])
  }

  async cancel(task) {
    const active = this.actives.get(task.session_id)
    if (!active || !matchesTask({ ...active.task, native_turn_id: active.record?.native_turn_id }, task)) throw fail('codex-turn-unavailable')
    const turnId = await active.ready.promise
    if (active.record.result) return
    active.record = this.store.put(LEDGER, { ...active.record, cancel_requested: true })
    active.interrupt ??= active.client.request('turn/interrupt', { threadId: task.session_id, turnId }).catch((error) => {
      active.interrupt = null
      if (!active.record.result) throw error
    })
    await active.interrupt
  }

  async reconcile(task) {
    const record = this.store?.get(LEDGER, task.id)
    if (this.store && !record && task.reason === 'worker-restarted' && !task.native_turn_id) {
      return { status: 'interrupted', reason: 'worker-restarted-before-start' }
    }
    if (!matchesTask(record, task) || !record.native_turn_id) return null
    if (record.result) return record.result
    if (this.actives.has(task.session_id)) return null
    const cwd = workspace(task.target_session_id ? (record.cwd ?? task.cwd ?? this.cwd) : (this.cwd ?? record.cwd))
    if (!sameWorkspace(cwd, record.cwd)) return null
    const client = await this.connect(cwd)
    const identity = await client.request('thread/read', { threadId: task.session_id })
    const thread = verifyThread(identity?.thread, task.session_id, cwd)
    let turn
    if (thread.historyMode === 'legacy') {
      const history = await client.request('thread/read', { threadId: task.session_id, includeTurns: true })
      turn = verifyThread(history?.thread, task.session_id, cwd).turns?.find((entry) => entry.id === record.native_turn_id)
    } else {
      let cursor
      for (let page = 0; page < 5; page++) {
        const history = await client.request('thread/turns/list', { threadId: task.session_id, limit: 20, sortDirection: 'desc', itemsView: 'full', cursor })
        turn = history?.data?.find((entry) => entry.id === record.native_turn_id)
        if (turn || !history?.nextCursor || history.nextCursor === cursor) break
        cursor = history.nextCursor
      }
    }
    if (!turn) return null
    const result = terminalValue(turn, record)
    if (result) this.store.put(LEDGER, { ...record, result })
    return result
  }

  async close() {
    this.closed = true
    const client = this.connection
    if (!client) return
    client.stop(fail('codex-adapter-closed'))
    await client.exited
  }
}
