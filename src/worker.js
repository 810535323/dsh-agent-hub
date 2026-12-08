import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { Store } from './store.js'
import { Rpc } from './rpc.js'
import { frame, parseFrame, PROTOCOL_VERSION, SESSION_ROUTING, SESSIONS_SYNC_TYPE, MAX_SYNC_SESSIONS, MAX_FRAME, MAX_WIRE_FRAME, TERMINAL, matchesTask, taskFields, resultOnly, legacyCodexDispatch, hasProtocolCapability, normalizeSessionSummary } from './protocol.js'
import { extractKeywords } from './session-search.js'
import { sameSecret, now, fail, safeError, sleep, writeConfig } from './util.js'
import { join } from 'node:path'
import { clientTLS } from './transport.js'
import { requestUnpair, finishUnpair } from './unpair.js'
import { DESKTOP_PROFILE, hasDesktopProfile, isDesktopRuntime } from './runtime-kind.js'
import {
  ATTACHMENTS, ATTACHMENT_DATA, CHUNK_TYPE, AttachmentReceiver, attachmentCapabilities, peerCapabilities,
  attachmentBytes, attachmentError, attachmentPrompt, peerAttachmentError, collectOutput, publishBundle, sendAttachmentMessage, taskAttachmentDirectory,
} from './attachments.js'

export class Worker {
  constructor({ dbPath, config, adapters, localPort = 9451, home, onUnpaired }) {
    const runtimes = Object.keys(adapters)
    const desktop = runtimes.find(isDesktopRuntime)
    if (desktop ? runtimes.length !== 1 || !hasDesktopProfile(config, desktop) : runtimes.some(runtime => runtime !== 'harness')) throw fail('worker-profile-mismatch')
    this.desktopRuntime = desktop
    this.home = home; this.onUnpaired = onUnpaired
    this.clientTLS = clientTLS(config)
    this.store = new Store(dbPath); this.config = config; this.adapters = adapters; this.localPort = localPort
    if (desktop) adapters[desktop].setStore?.(this.store)
    this.attachmentDir = config.cwd && join(config.cwd, '.agent-hub-attachments')
    const baseCaps = attachmentCapabilities(config.allow_attachment_data ?? process.env.AGENT_HUB_ATTACHMENT_DATA === '1')
    this.capabilities = desktop ? [...baseCaps, SESSION_ROUTING] : baseCaps
    this.peerCapabilities = []
    this.attachmentReceiver = new AttachmentReceiver()
    this.running = new Set(); this.refreshing = false; this.stopped = false; this.instance = randomUUID()
    this.executions = new Set(); this.controlsApplying = new Set()
    this.bindingChanges = new Set(); this.runtimeErrors = new Map(); this.checks = new Map()
    this.refreshingRuntimes = new Set(); this.lastSessionSync = new Map(); this.lastSessionPoll = new Map(); this.pollingSessions = new Set()
    this.server = http.createServer((req, res) => this.handleControl(req, res).catch((e) => {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: safeError(e) }))
    }))
    this.local = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME })
    this.server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/harness' || !sameSecret(req.headers.authorization, 'Bearer ' + config.local_token) || !adapters.harness || this.harnessSocket?.readyState === WebSocket.OPEN) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return }
      this.local.handleUpgrade(req, socket, head, (ws) => {
        this.harnessSocket = ws
        const rpc = new Rpc((m) => ws.send(JSON.stringify(m)))
        ws.on('message', (raw) => { try { rpc.receive(JSON.parse(String(raw))) } catch { ws.close() } })
        ws.on('error', () => {})
        ws.once('close', () => { rpc.close(); if (!this.stopped) { this.markUnavailable('harness'); this.announce() } })
        adapters.harness.attach(rpc); void this.refresh()
      })
    })
  }
  async start() {
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.localPort, '127.0.0.1', resolve) })
    for (const task of this.store.all('tasks').filter((t) => !TERMINAL.has(t.status))) {
      if (task.status === 'accepted' && (this.desktopRuntime || legacyCodexDispatch(task))) {
        const reason = this.desktopRuntime ? 'worker-restarted-before-start' : 'legacy-codex-routing-unsupported'
        this.finish(task.id, { status: 'interrupted', reason })
      } else {
        const reason = this.retiredSubmission(task) ? 'legacy-codex-result-requires-review' : 'worker-restarted'
        const recovery = { ...task, status: 'uncertain', reason }
        this.store.put('tasks', recovery)
        this.emitState(recovery)
      }
    }
    for (const binding of this.store.all('bindings')) this.markUnavailable(binding.id)
    void this.refresh(); this.connect()
    this.timer = setInterval(() => {
      this.flush(); void this.refresh(); this.schedule()
      if (this.desktopRuntime && this.ready) void this.pollSessions(this.desktopRuntime, this.adapters[this.desktopRuntime])
      for (const c of this.store.all('controls').filter((c) => c.state === 'pending')) void this.applyControl(c.id)
      for (const i of this.store.all('interactions').filter((i) => !i.resolved && i.expires_at < Date.now())) {
        const t = this.store.get('tasks', i.task_id)
        if (t && !TERMINAL.has(t.status) && !this.retiredSubmission(t)) {
          Promise.resolve(i.kind === 'approval' ? this.adapters[t.runtime].decision(t, i, 'rejected') : this.adapters[t.runtime].cancel(t)).then(() => this.resolveInteraction(t.id, i.native_id)).catch(() => {})
        }
      }
    }, 1000); this.timer.unref()
    return this
  }
  sessionKey(runtime, sessionId) { return runtime + ':' + sessionId }
  hasRunningRuntime(runtime) {
    for (const key of this.running) if (key.startsWith(runtime + ':')) return true
    return false
  }
  endpoints() {
    return Object.keys(this.adapters).map((runtime) => {
      const b = this.store.get('bindings', runtime)
      const uncertain = this.desktopRuntime && this.store.all('tasks').some(t => t.runtime === this.desktopRuntime && t.status === 'uncertain' && (!b?.session_id || t.session_id === b.session_id))
      const binding = this.desktopRuntime && this.bindingChanges.has(runtime)
      const restarting = this.desktopRuntime && this.replacing
      const reason = restarting ? 'desktop-worker-restarting' : uncertain ? 'desktop-execution-requires-reconciliation' : binding ? 'desktop-session-binding' : this.runtimeErrors.get(runtime)
      return { runtime, binding_version: b?.version || 1, session_id: b?.session_id || null, ready: b?.ready === true && !uncertain && !binding && !restarting, context_reset: b?.context_reset === true, ...(reason ? { unavailable_reason: reason } : {}) }
    })
  }
  markUnavailable(runtime) { const b = this.store.get('bindings', runtime); if (b) this.store.put('bindings', { ...b, ready: false }) }
  async refresh() {
    if (this.stopped || this.unpairing || this.unpaired || this.revoked || this.replacing) return
    await Promise.all(Object.entries(this.adapters).map(async ([runtime, adapter]) => {
        if (this.hasRunningRuntime(runtime) || this.bindingChanges.has(runtime) || this.refreshingRuntimes.has(runtime)) return
        this.refreshingRuntimes.add(runtime); this.refreshing = true
        const before = this.store.get('bindings', runtime)
        try {
          if (this.desktopRuntime) await this.reconcileTasks(runtime, adapter)
          if (this.desktopRuntime && !before?.session_id) throw fail('desktop-session-not-bound')
          const result = await adapter.ensure(before, this.config.cwd)
          if (typeof result?.session_id !== 'string' || !result.session_id) throw fail('invalid-session-identity')
          const changed = before?.session_id && before.session_id !== result.session_id
          if (changed && this.desktopRuntime) throw fail('session-mismatch')
          if (this.stopped) return
          this.runtimeErrors.delete(runtime)
          if (changed) for (const t of this.store.all('tasks').filter((t) => t.runtime === runtime && t.status === 'accepted')) this.finish(t.id, { status: 'interrupted', reason: 'binding-replaced-before-start' })
          this.store.put('bindings', { id: runtime, session_id: result.session_id, version: changed ? before.version + 1 : before?.version || 1, ready: true, context_reset: !!changed || before?.context_reset === true })
          if (!this.desktopRuntime) await this.reconcileTasks(runtime, adapter)
        } catch (e) { this.runtimeErrors.set(runtime, safeError(e)); this.markUnavailable(runtime) }
        finally {
          this.refreshingRuntimes.delete(runtime); this.refreshing = this.refreshingRuntimes.size > 0
          if (!this.stopped) { this.announce(); if (this.desktopRuntime) this.schedule() }
        }
    }))
  }
  async reconcileTasks(runtime, adapter) {
    for (const task of this.store.all('tasks').filter(t => t.runtime === runtime && t.status === 'uncertain')) {
      try {
        const submission = this.retiredSubmission(task)
        const result = submission ? submission.result : await adapter.reconcile(task)
        if (result && TERMINAL.has(result.status)) this.finish(task.id, result)
      } catch {}
    }
  }
  retiredSubmission(task) {
    // Historical bridge evidence stays readable without reopening Codex logs or invoking UI automation.
    return !this.desktopRuntime && this.store.get('codex_desktop_submissions', task.id + ':' + task.attempt_id)
  }
  connect() {
    if (this.stopped || this.unpaired || this.revoked) return
    const url = new URL('/v2/worker', this.config.hub); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('device_id', this.config.device_id)
    this.ws = new WebSocket(url, { ...this.clientTLS, headers: { Authorization: 'Bearer ' + this.config.token }, maxPayload: MAX_WIRE_FRAME, handshakeTimeout: 10000 })
    this.ready = false
    this.ws.on('open', () => { this.connected_at = now(); this.connection_error = null; this.announce(true) })
    this.ws.on('error', (e) => { this.connection_error = safeError(e) })
    this.ws.on('message', (raw) => {
      if (this.stopped) return
      try { this.receive(parseFrame(raw)) } catch { this.ws.close(4002, 'invalid message or storage unavailable') }
    })
    this.ws.on('close', (code) => {
      this.ready = false
      this.peerCapabilities = []
      this.attachmentReceiver.reset()
      for (const c of this.checks.values()) { clearTimeout(c.timer); c.reject(fail('offline')) }; this.checks.clear()
      if (this.stopped) return
      if (code === 4003) {
        this.revoked = true; this.connection_error = 'device-unpaired'
        if (this.home) void this.unpair().catch((e) => { this.connection_error = safeError(e) })
        return
      }
      // Unstarted work must not run merely because the device later comes online.
      for (const task of this.store.all('tasks').filter((t) => t.status === 'accepted')) this.finish(task.id, { status: 'interrupted', reason: 'disconnected-before-start' })
      if (!this.stopped && !this.unpaired && !this.revoked) this.reconnectTimer = setTimeout(() => this.connect(), 1500)
    })
  }
  announce(force = false) {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    const endpoints = this.endpoints(); const signature = JSON.stringify(endpoints)
    if (force || signature !== this.lastAnnouncement) {
      this.lastAnnouncement = signature
      this.send(frame('hello', { instance_id: this.instance, endpoints, protocol_version: PROTOCOL_VERSION, capabilities: this.capabilities, ...(this.desktopRuntime ? { worker_profile: DESKTOP_PROFILE } : {}) }))
    }
  }
  receive(m) {
    this.last_contact_at = now()
    if (m.type === 'connection.checked') {
      const check = this.checks.get(m.payload.nonce)
      if (check && m.payload.device_id === this.config.device_id) { clearTimeout(check.timer); this.checks.delete(m.payload.nonce); check.resolve({ connected: true, checked_at: now(), latency_ms: Date.now() - check.started }) }
      return
    }
    if (m.type === 'hello.ready') {
      if (this.desktopRuntime && (m.payload.worker_profile !== DESKTOP_PROFILE || m.payload.runtime !== this.desktopRuntime)) {
        this.connection_error = 'hub-does-not-support-desktop-workers'
        throw fail(this.connection_error)
      }
      this.peerCapabilities = [
        ...peerCapabilities(m.payload, PROTOCOL_VERSION),
        ...(hasProtocolCapability(m.payload, SESSION_ROUTING, PROTOCOL_VERSION) ? [SESSION_ROUTING] : []),
      ]
      this.ready = true
      this.lastSessionSync.clear()
      for (const t of this.store.all('tasks').filter((t) => ['accepted', 'starting', 'running', 'uncertain'].includes(t.status))) this.emitState(t)
      this.flush(); this.schedule()
      if (this.desktopRuntime) {
        this.syncSessions(this.desktopRuntime, { force: true })
        void this.pollSessions(this.desktopRuntime, this.adapters[this.desktopRuntime], true)
      }
      return
    }
    if (m.type === 'ack') { this.store.acknowledge(m); return }
    if (m.type === CHUNK_TYPE) {
      if (this.ready && this.peerCapabilities.includes(ATTACHMENTS) &&
          typeof m.payload.transfer_id === 'string' && !this.store.receipt(m.payload.transfer_id)) this.attachmentReceiver.push(m)
      return
    }
    if (!['task.dispatch', 'task.cancel', 'task.decision'].includes(m.type)) throw fail('unknown-message')
    const oldReceipt = this.store.receipt(m.message_id)
    if (oldReceipt) { if (oldReceipt.task_id !== m.task_id || oldReceipt.attempt_id !== m.attempt_id) throw fail('receipt-mismatch'); this.send(oldReceipt); return }
    let task = this.store.get('tasks', m.task_id)
    const ack = frame('ack', { ack_id: m.message_id, persisted: true, received_at: now() }, { task_id: m.task_id, attempt_id: m.attempt_id, binding_version: m.binding_version })
    if (m.type === 'task.dispatch') {
      if (m.payload.runtime !== (this.desktopRuntime || 'harness') || this.desktopRuntime && !this.ready) throw fail('worker-profile-mismatch')
      const b = this.store.get('bindings', m.payload.runtime)
      const dynamicSession = typeof m.payload.target_session_id === 'string' && m.payload.target_session_id.trim() ? m.payload.target_session_id.trim() : null
      if (dynamicSession && (!this.desktopRuntime || dynamicSession.length > 256)) throw fail('session-routing-unsupported')
      const targetCwd = typeof m.payload.cwd === 'string' && m.payload.cwd.trim() ? m.payload.cwd.trim().slice(0, 2048) : undefined
      const effectiveSessionId = dynamicSession || m.payload.session_id
      const bindingMismatch = dynamicSession
        ? !b?.ready || b.version !== m.binding_version
        : !b?.ready || b.version !== m.binding_version || b.session_id !== m.payload.session_id
      const retired = legacyCodexDispatch(m.payload)
      if (bindingMismatch && !this.desktopRuntime && !retired) throw fail('binding-mismatch')
      const rejection = retired ? 'legacy-codex-routing-unsupported' : bindingMismatch ? 'binding-changed-before-start' : null
      if (task && !matchesTask(task, m)) throw fail('task-mismatch')
      this.store.transaction(() => {
        if (!task) {
          task = {
            id: m.task_id, attempt_id: m.attempt_id, binding_version: m.binding_version, runtime: m.payload.runtime,
            session_id: effectiveSessionId, prompt: m.payload.prompt, status: 'accepted', created_at: now(),
            ...(dynamicSession ? { target_session_id: dynamicSession } : {}),
            ...(targetCwd ? { cwd: targetCwd } : {}),
          }
          try { if (!rejection) Object.assign(task, this.receiveDispatchAttachments(m)) }
          catch (error) {
            this.attachmentReceiver.reset()
            const code = ack.payload.attachment_error = attachmentError(error)
            const result = { ...resultOnly({ status: 'failed', reason: code }), attachment_error: code }
            task = { ...task, status: 'failed', result, rejected_dispatch_id: m.message_id, finished_at: now() }
            // Reconnect can deliver the rejection even if the dispatch ACK was lost.
            this.store.enqueue(frame('task.result', result, taskFields(task)))
          }
          if (rejection) {
            this.attachmentReceiver.reset()
            const result = resultOnly({ status: 'interrupted', reason: rejection })
            task = { ...task, status: result.status, result, finished_at: now() }
            this.store.enqueue(frame('task.result', result, taskFields(task)))
          }
          this.store.put('tasks', task)
          if (task.status === 'accepted') this.emitState(task)
        }
        this.store.received(m, ack)
      })
      if (!ack.payload.attachment_error) this.send(ack)
      this.flush(); this.schedule(); return
    }
    if (!task && m.type === 'task.cancel') {
      task = { id: m.task_id, attempt_id: m.attempt_id, binding_version: m.binding_version, status: 'cancelled', reason: 'never-accepted' }
      this.store.transaction(() => {
        this.store.put('tasks', task); this.store.received(m, ack)
        this.store.enqueue(frame('task.result', { status: 'cancelled', reason: 'never-accepted' }, taskFields(task)))
      })
      this.send(ack); this.flush(); return
    }
    if (!matchesTask(task, m)) throw fail('task-mismatch')
    // Commit control intent before invoking native APIs; replay reconciles through local state.
    this.store.transaction(() => {
      this.store.put('controls', { id: m.message_id, type: m.type, task_id: task.id, payload: m.payload, state: 'pending' })
      this.store.received(m, ack)
    })
    this.send(ack); void this.applyControl(m.message_id)
  }
  receiveDispatchAttachments(message) {
    const { attachments, return_attachments, attachment_error } = message.payload
    if (attachments === undefined) this.attachmentReceiver.reset()
    if (attachments === undefined && return_attachments === undefined && attachment_error === undefined) return {}
    if (!this.attachmentDir || !this.peerCapabilities.includes(ATTACHMENTS)) throw fail('attachment-not-negotiated')
    if (attachment_error !== undefined) throw fail(peerAttachmentError(attachment_error))
    if (return_attachments !== undefined && return_attachments !== true) throw fail('attachment-manifest')
    const options = { allowData: this.capabilities.includes(ATTACHMENT_DATA) && this.peerCapabilities.includes(ATTACHMENT_DATA) }
    const data = {}
    if (attachments !== undefined) {
      const bundle = this.attachmentReceiver.take(message, options)
      data.input_attachments = publishBundle(this.attachmentDir, message.task_id, 'inputs', bundle, options)
    }
    if (return_attachments) {
      data.output_dir = taskAttachmentDirectory(this.attachmentDir, message.task_id, 'outputs', true)
      data.allow_attachment_data = options.allowData
    }
    return data
  }
  async applyControl(id) {
    if (this.stopped || this.controlsApplying.has(id)) return
    const c = this.store.get('controls', id); if (!c || c.state !== 'pending') return
    const t = this.store.get('tasks', c.task_id); if (!t) return
    this.controlsApplying.add(id)
    try {
      if (!TERMINAL.has(t.status) && this.retiredSubmission(t)) {
        this.store.put('controls', { ...c, state: 'requires-local-action', reason: 'legacy-codex-routing-unsupported' })
        return
      }
      if (c.type === 'task.cancel') {
        if (!TERMINAL.has(t.status)) {
          if (t.status !== 'accepted') await this.adapters[t.runtime].cancel(t)
          if (t.status === 'accepted') this.finish(t.id, { status: 'cancelled' })
        }
      } else if (!TERMINAL.has(t.status)) {
        const interaction = this.store.get('interactions', c.payload.interaction_id)
        if (interaction && !interaction.resolved && interaction.expires_at > Date.now()) {
          await this.adapters[t.runtime].decision(t, interaction, c.payload.answer)
          this.resolveInteraction(t.id, interaction.native_id)
        }
      }
      this.store.put('controls', { ...c, state: 'applied' })
    } catch (error) {
      if (this.desktopRuntime && c.type === 'task.decision' && error?.code === 'invalid-answer') {
        this.store.transaction(() => {
          this.store.put('controls', { ...c, state: 'rejected', reason: 'invalid-answer' })
          this.store.enqueue(frame('task.answer-rejected', { interaction_id: c.payload.interaction_id }, taskFields(t)))
        }); this.flush()
      }
      // A transport failure does not prove whether the native runtime received a decision.
    }
    finally { this.controlsApplying.delete(id) }
  }
  emitState(task) { this.store.enqueue(frame('task.state', { status: task.status, ...(task.native_turn_id ? { native_turn_id: String(task.native_turn_id) } : {}), ...(task.status === 'uncertain' && task.reason ? { reason: task.reason } : {}) }, taskFields(task))) }
  update(id, fields) {
    const task = this.store.get('tasks', id); if (!task || TERMINAL.has(task.status)) return
    const next = { ...task, ...fields }
    this.store.transaction(() => { this.store.put('tasks', next); this.emitState(next) }); this.flush()
  }
  interaction(taskId, value) {
    const task = this.store.get('tasks', taskId); if (!task || TERMINAL.has(task.status)) return
    const interaction = { ...value, id: taskId + ':' + value.interaction_id, native_id: value.interaction_id, task_id: taskId, expires_at: Date.now() + 3600000, resolved: false }
    this.store.transaction(() => {
      this.store.put('interactions', interaction)
      this.store.put('tasks', { ...task, status: value.kind === 'approval' ? 'waiting_approval' : 'waiting_input' })
      this.store.enqueue(frame('task.interaction', value, taskFields(task)))
    }); this.flush()
  }
  resolveInteraction(taskId, nativeId) {
    const task = this.store.get('tasks', taskId); const interaction = this.store.get('interactions', taskId + ':' + nativeId)
    if (!task || !interaction || interaction.resolved) return
    this.store.transaction(() => {
      this.store.put('interactions', { ...interaction, resolved: true })
      if (!TERMINAL.has(task.status)) this.store.put('tasks', { ...task, status: 'running' })
      this.store.enqueue(frame('task.interaction-resolved', { interaction_id: nativeId }, taskFields(task)))
    }); this.flush()
  }
  finish(id, value) {
    const task = this.store.get('tasks', id); if (!task || TERMINAL.has(task.status)) return
    const result = resultOnly(value)
    if (task.output_dir) {
      try {
        const options = {
          used: attachmentBytes(task.input_attachments),
          allowData: task.allow_attachment_data === true,
        }
        const bundle = collectOutput(this.attachmentDir, task.id, options)
        if (bundle.manifest.length) {
          publishBundle(this.attachmentDir, task.id, 'results', bundle, options)
          result.attachments = bundle.manifest
        }
      } catch (error) { result.attachment_error = attachmentError(error) }
    }
    this.store.transaction(() => {
      this.store.put('tasks', { ...task, status: result.status, result, finished_at: now() })
      this.store.enqueue(frame('task.result', result, taskFields(task)))
    }); this.flush()
    if (this.desktopRuntime && task.session_id) {
      this.touchSessionIndex(task.runtime, task.session_id, {
        cwd: task.cwd, status: 'idle', last_active_at: now(),
        prompt: task.prompt, answer: result.answer,
      })
    }
  }
  touchSessionIndex(runtime, sessionId, patch = {}) {
    if (!this.desktopRuntime || !sessionId) return
    const id = this.sessionKey(runtime, sessionId)
    const prev = this.store.get('session_index', id) || { id, session_id: sessionId, runtime, title: null, cwd: this.config.cwd || '', keywords: [], last_summary: '', last_active_at: null, status: 'idle' }
    const nextTitle = patch.title !== undefined ? patch.title : prev.title
    const nextCwd = patch.cwd || prev.cwd || this.config.cwd || ''
    const mergedKwText = [nextTitle || '', nextCwd, patch.prompt || '', patch.answer || ''].filter(Boolean).join(' ')
    const extracted = mergedKwText ? extractKeywords(mergedKwText, 16) : []
    const keywords = [...new Set([...(extracted || []), ...(prev.keywords || [])])].slice(0, 24)
    const rawSummary = (patch.answer || patch.prompt || '').replace(/\s+/g, ' ').trim()
    const last_summary = rawSummary ? rawSummary.slice(0, 240) : (patch.last_summary !== undefined ? patch.last_summary : prev.last_summary)
    const next = {
      id,
      ...normalizeSessionSummary({
        session_id: sessionId, runtime, title: nextTitle, cwd: nextCwd, keywords, last_summary,
        last_active_at: patch.last_active_at || prev.last_active_at || now(),
        status: patch.status || prev.status || 'idle',
      }, runtime),
    }
    this.store.put('session_index', next)
    this.syncSessions(runtime)
  }
  async pollSessions(runtime, adapter, force = false) {
    if (!this.desktopRuntime || !adapter || typeof adapter.listSessions !== 'function') return
    if (this.stopped || this.unpairing || this.unpaired || this.revoked || this.replacing || this.bindingChanges.has(runtime)) return
    if (this.pollingSessions.has(runtime)) return
    const last = this.lastSessionPoll.get(runtime) || 0
    if (!force && Date.now() - last < 30000) return
    this.pollingSessions.add(runtime)
    this.lastSessionPoll.set(runtime, Date.now())
    try {
      const listed = await adapter.listSessions()
      if (this.stopped) return
      const rows = Array.isArray(listed?.sessions) ? listed.sessions : []
      const seen = new Set()
      this.store.transaction(() => {
        for (const row of rows) {
          if (!row?.session_id) continue
          const id = this.sessionKey(runtime, row.session_id)
          seen.add(id)
          const prev = this.store.get('session_index', id)
          const liveStatus = this.running.has(id)
            ? 'running'
            : this.store.all('tasks').some(t => t.runtime === runtime && t.session_id === row.session_id && t.status === 'uncertain')
              ? 'uncertain'
              : (row.status === 'running' ? 'running' : 'idle')
          const title = row.title ?? prev?.title ?? null
          const cwd = row.cwd || prev?.cwd || this.config.cwd || ''
          const extracted = extractKeywords([title || '', cwd, row.last_summary || ''].join(' '), 16)
          const keywords = [...new Set([...(prev?.keywords || []), ...extracted])].slice(0, 24)
          const entry = {
            id,
            ...normalizeSessionSummary({
              session_id: row.session_id, runtime, title, cwd, keywords,
              last_summary: prev?.last_summary || row.last_summary || '',
              last_active_at: row.last_active_at || prev?.last_active_at || null,
              status: liveStatus,
            }, runtime),
          }
          this.store.put('session_index', entry)
        }
        const bound = this.store.get('bindings', runtime)
        if (bound?.session_id) {
          const boundId = this.sessionKey(runtime, bound.session_id)
          if (!seen.has(boundId) && !this.store.get('session_index', boundId)) {
            const bindingMeta = adapter.binding?.id === bound.session_id ? adapter.binding : null
            this.store.put('session_index', {
              id: boundId,
              ...normalizeSessionSummary({
                session_id: bound.session_id, runtime,
                title: bindingMeta?.title || null, cwd: bindingMeta?.directory || this.config.cwd || '',
                keywords: extractKeywords([bindingMeta?.title || '', bindingMeta?.directory || this.config.cwd || ''].join(' '), 12),
                last_summary: '', last_active_at: now(), status: this.running.has(boundId) ? 'running' : 'idle',
              }, runtime),
            })
          }
        }
      })
      this.syncSessions(runtime, { force, truncated: listed?.truncated === true })
    } catch {}
    finally { this.pollingSessions.delete(runtime) }
  }
  syncSessions(runtime, { force = false, truncated = false } = {}) {
    if (!this.desktopRuntime || !this.ready || this.ws?.readyState !== WebSocket.OPEN) return
    if (!this.peerCapabilities.includes(SESSION_ROUTING)) return
    const records = this.store.byPrefix('session_index', runtime + ':')
      .map(({ id, ...entry }) => {
        const key = this.sessionKey(runtime, entry.session_id)
        const liveStatus = this.running.has(key)
          ? 'running'
          : this.store.all('tasks').some(t => t.runtime === runtime && t.session_id === entry.session_id && t.status === 'uncertain')
            ? 'uncertain'
            : entry.status
        return normalizeSessionSummary({ ...entry, status: liveStatus }, runtime)
      })
      .sort((a, b) => String(b.last_active_at || '').localeCompare(String(a.last_active_at || '')))
      .slice(0, MAX_SYNC_SESSIONS)
    const payload = { runtime, sessions: records, truncated: truncated === true }
    const signature = JSON.stringify(payload)
    if (!force && this.lastSessionSync.get(runtime) === signature) return
    this.lastSessionSync.set(runtime, signature)
    this.send(frame(SESSIONS_SYNC_TYPE, payload))
  }
  schedule() {
    if (!this.ready || this.stopped || this.unpairing || this.unpaired || this.revoked || this.replacing) return
    for (const [runtime, adapter] of Object.entries(this.adapters)) {
      if (this.bindingChanges.has(runtime) || !this.store.get('bindings', runtime)?.ready) continue
      if (this.desktopRuntime && this.refreshingRuntimes.has(runtime)) continue
      const accepted = this.store.all('tasks').filter((t) => t.runtime === runtime && t.status === 'accepted')
      for (const task of accepted) {
        const key = this.sessionKey(runtime, task.session_id)
        if (this.running.has(key)) continue
        if (this.store.all('tasks').some((t) => t.runtime === runtime && t.session_id === task.session_id && t.status === 'uncertain' && !this.retiredSubmission(t))) continue
        this.running.add(key); this.update(task.id, { status: 'starting' })
        this.touchSessionIndex(runtime, task.session_id, { cwd: task.cwd, status: 'running', last_active_at: now(), prompt: task.prompt })
        const hooks = {
          started: (turn) => this.update(task.id, { status: 'running', native_turn_id: String(turn) }),
          interaction: (value) => this.interaction(task.id, value), resolved: (id) => this.resolveInteraction(task.id, id),
        }
        const execute = () => this.desktopRuntime
          ? adapter.run({ ...task, prompt: '【Agent Hub task=' + task.id + '】\n' + task.prompt + attachmentPrompt(task) }, hooks)
          : adapter.run(task, hooks)
        const execution = Promise.resolve().then(execute).then((result) => this.finish(task.id, result)).catch((e) => {
          this.update(task.id, { status: 'uncertain', reason: safeError(e) })
          this.touchSessionIndex(runtime, task.session_id, { status: 'uncertain', last_active_at: now() })
        }).finally(() => { this.running.delete(key); this.executions.delete(execution); this.schedule() })
        this.executions.add(execution)
      }
    }
  }
  send(m) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)) }
  flush() {
    if (!this.ready) return
    for (const m of this.store.pending()) {
      if (this.ws.bufferedAmount > MAX_WIRE_FRAME) break
      if (m.type === 'task.result' && m.payload.attachment_error) {
        const rejected = this.store.get('tasks', m.task_id)?.rejected_dispatch_id
        const receipt = rejected && this.store.receipt(rejected)
        if (receipt) this.send(receipt)
      }
      sendAttachmentMessage(value => this.send(value), m, this.attachmentDir, 'results', this.capabilities.filter(capability => this.peerCapabilities.includes(capability)))
    }
  }
  status() {
    return { device_id: this.config.device_id, hub: this.config.hub, connected: this.ready === true, connected_at: this.connected_at || null, last_contact_at: this.last_contact_at || null, connection_error: this.connection_error || null, endpoints: this.endpoints(), pending_messages: this.store.pending().length, active_tasks: this.store.all('tasks').filter((t) => !TERMINAL.has(t.status)).map(({ id, runtime, status }) => ({ id, runtime, status })) }
  }
  checkCommunication({ duringHandshake = false } = {}) {
    if (this.ws?.readyState !== WebSocket.OPEN || (!this.ready && !duringHandshake)) return Promise.reject(fail('offline'))
    const nonce = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.checks.delete(nonce); reject(fail('communication-timeout')) }, 4000)
      this.checks.set(nonce, { resolve, reject, timer, started: Date.now() })
      this.send(frame('connection.check', { nonce }))
    })
  }
  async prepareDesktopRestart() {
    if (!this.desktopRuntime || this.stopped || this.replacing || this.unpairing || this.unpaired || this.revoked) throw fail('desktop-restart-unavailable')
    const busy = () => this.running.size > 0 || this.bindingChanges.size > 0 || this.store.all('tasks').some(task => !TERMINAL.has(task.status))
    if (busy()) throw fail('runtime-has-active-tasks')
    this.replacing = true
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.announce(true)
        // The round trip drains frames the Hub sent before seeing the unready endpoint.
        await this.checkCommunication({ duringHandshake: true })
      }
      if (busy()) throw fail('runtime-has-active-tasks')
    } catch (error) {
      this.replacing = false
      this.announce(true)
      this.schedule()
      throw error
    }
  }
  async bindSession(runtime, sessionId) {
    if (this.unpairing || this.unpaired || this.revoked || this.replacing) throw fail('device-unpaired-or-replacing')
    const adapter = this.adapters[runtime]
    if (!adapter?.bindSession) throw fail('unknown-runtime')
    if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256)) throw fail('invalid-session-id')
    const busy = () => this.hasRunningRuntime(runtime) || this.store.all('tasks').some((t) => t.runtime === runtime && !TERMINAL.has(t.status))
    if (this.bindingChanges.has(runtime) || busy()) throw fail('runtime-has-active-tasks')
    this.bindingChanges.add(runtime)
    try {
      if (this.desktopRuntime && this.ws?.readyState === WebSocket.OPEN) {
        // Freeze Hub dispatch and drain earlier frames before changing the local binding.
        this.announce()
        await this.checkCommunication({ duringHandshake: true })
      }
      while (this.refreshingRuntimes.has(runtime)) await sleep(10)
      if (this.stopped || busy()) throw fail('runtime-has-active-tasks')
      const before = this.store.get('bindings', runtime)
      this.markUnavailable(runtime); this.announce()
      const result = await adapter.bindSession(sessionId, this.config.cwd)
      if (!result?.session_id || (sessionId && result.session_id !== sessionId)) throw fail('session-mismatch')
      const changed = before?.session_id !== result.session_id
      const binding = { id: runtime, session_id: result.session_id, version: changed ? (before?.version || 0) + 1 : before.version, ready: true, context_reset: changed }
      this.store.put('bindings', binding); this.runtimeErrors.delete(runtime); this.announce(); return binding
    } catch (error) { this.runtimeErrors.set(runtime, safeError(error)); throw error }
    finally {
      this.bindingChanges.delete(runtime)
      if (this.desktopRuntime) this.announce()
      this.schedule()
    }
  }
  async handleControl(req, res) {
    if (req.url !== '/control' || req.method !== 'POST') { res.writeHead(404); res.end(); return }
    if (!sameSecret(req.headers.authorization, 'Bearer ' + this.config.local_token)) { res.writeHead(401); res.end(); return }
    const chunks = []; let size = 0
    for await (const chunk of req) { size += chunk.length; if (size > MAX_FRAME) throw fail('body-too-large'); chunks.push(chunk) }
    const { method, payload = {} } = JSON.parse(Buffer.concat(chunks).toString())
    let value
    if (method === 'status') value = this.status()
    else if (method === 'communication.check') value = await this.checkCommunication()
    else if (method === 'session.bind') value = await this.bindSession(payload.runtime, payload.session_id)
    else if (method === 'unpair') value = await this.unpair()
    else if (method === 'pair.replace') {
      value = await this.preparePairReplace(payload)
      const operation = value
      res.once('finish', () => setImmediate(() => {
        void Promise.resolve().then(() => this.onPairReplace(payload)).then((result) => {
          writeConfig(join(this.home, 'pair-replace-state.json'), { ...operation, state: 'completed', result, completed_at: now() })
        }).catch((error) => {
          this.replacing = false
          writeConfig(join(this.home, 'pair-replace-state.json'), { ...operation, state: 'failed', error: safeError(error), ...(error.autostart_restore_error ? { autostart_restore_error: error.autostart_restore_error } : {}), completed_at: now() })
          if (!this.stopped) { void this.refresh(); this.schedule() }
        })
      }))
    }
    else throw fail('unknown-control-method')
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, value }))
  }
  async preparePairReplace(input) {
    if (!this.onPairReplace || !this.home) throw fail('running-worker-needs-upgrade-for-replace')
    if (input.replace !== true || !Array.isArray(input.runtimes) || !input.runtimes.length || input.runtimes.length !== 1 || input.runtimes[0] !== 'harness') throw fail('invalid-pair-replacement')
    if (this.replacing || this.unpairing || this.unpaired) throw fail('pair-replacement-in-progress')
    const busy = () => this.store.all('tasks').some((t) => !TERMINAL.has(t.status))
    if (busy()) throw fail('runtime-has-active-tasks')
    this.replacing = true
    try {
      for (const runtime of Object.keys(this.adapters)) this.markUnavailable(runtime)
      this.announce(true)
      // Ordered WSS round trip drains dispatches sent before the not-ready announcement.
      await this.checkCommunication()
      if (busy()) throw fail('runtime-has-active-tasks')
      const operation = { operation_id: randomUUID(), previous_device_id: this.config.device_id, state: 'accepted', accepted_at: now() }
      writeConfig(join(this.home, 'pair-replace-state.json'), operation)
      return operation
    } catch (error) { this.replacing = false; void this.refresh(); this.schedule(); throw error }
  }
  unpair() {
    if (this.unpairPromise) return this.unpairPromise
    if (this.replacing) return Promise.reject(fail('pair-replacement-in-progress'))
    if (!this.home) return Promise.reject(fail('worker-home-required'))
    this.unpairing = true
    this.unpairPromise = (async () => {
      while (this.refreshing || this.bindingChanges.size) await sleep(10)
      if (this.store.all('tasks').some((t) => !TERMINAL.has(t.status))) throw fail('runtime-has-active-tasks')
      const receipt = await requestUnpair(this.config)
      const result = finishUnpair(this.home, this.config, receipt)
      this.unpaired = true; this.ready = false
      setImmediate(() => this.onUnpaired?.())
      return result
    })().catch((error) => { this.unpairPromise = null; throw error }).finally(() => { this.unpairing = false; if (!this.unpaired) this.schedule() })
    return this.unpairPromise
  }
  close() { return this.closing ??= this.closeOnce() }
  async closeOnce() {
    this.stopped = true; clearInterval(this.timer); clearTimeout(this.reconnectTimer)
    this.ws?.terminate(); this.harnessSocket?.terminate()
    for (const check of this.checks.values()) { clearTimeout(check.timer); check.reject(fail('worker-stopped')) }; this.checks.clear()
    for (const adapter of Object.values(this.adapters)) await adapter.close?.()
    await Promise.allSettled([...this.executions])
    while (this.refreshing || this.controlsApplying.size || this.bindingChanges.size) await sleep(10)
    await this.unpairPromise?.catch(() => {})
    await new Promise((r) => this.local.close(r)); await new Promise((r) => this.server.close(r))
    this.store.close()
  }
}
