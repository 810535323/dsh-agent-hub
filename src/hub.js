import http from 'node:http'
import https from 'node:https'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { randomUUID, X509Certificate } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import { Store } from './store.js'
import { frame, parseFrame, VERSION, PROTOCOL_VERSION, SESSION_ROUTING, SESSIONS_SYNC_TYPE, MAX_SYNC_SESSIONS, MAX_FRAME, MAX_WIRE_FRAME, matchesTask, taskFields, TERMINAL, resultOnly, legacyCodexDispatch, hasProtocolCapability, normalizeSessionSummary } from './protocol.js'
import { secret, digest, sameSecret, fail, now, requireText } from './util.js'
import { isLoopback } from './transport.js'
import { serveRelease } from './releases.js'
import { ensureTaskNotice } from './reports.js'
import { searchTasks } from './task-search.js'
import { searchSessionCatalog } from './session-search.js'
import { DESKTOP_PROFILE, DESKTOP_RUNTIMES, deviceRuntime, isDesktopRuntime } from './runtime-kind.js'
import { buildInfo } from './build-info.js'
import {
  ATTACHMENTS, ATTACHMENT_DATA, CHUNK_TYPE, AttachmentReceiver, attachmentCapabilities, peerCapabilities,
  attachmentBytes, attachmentError, peerAttachmentError, publishBundle, readAttachmentSources, readPublishedBundle, sendAttachmentMessage,
} from './attachments.js'

async function body(req) {
  const chunks = []; let bytes = 0
  for await (const c of req) { bytes += c.length; if (bytes > MAX_FRAME) throw fail('body-too-large'); chunks.push(c) }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}')
}
const reply = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }

const CONSOLE_TEST_ANSWER = 'AGENT_HUB_OK'
const CONSOLE_TEST_PROMPT = 'This is an Agent Hub connection test. Reply with exactly AGENT_HUB_OK. Do not call tools, change files, or ask questions.'
const MAX_CA_FILE_BYTES = 64 * 1024

function publicRootCertificate(data) {
  if (data.length > MAX_CA_FILE_BYTES) return null
  const pem = data.toString('utf8').trim()
  if (!/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/]+={0,2}\r?\n)+-----END CERTIFICATE-----$/.test(pem)) return null
  try {
    const cert = new X509Certificate(pem)
    const time = Date.now()
    if (!cert.ca || !cert.checkIssued(cert) || !cert.verify(cert.publicKey) ||
        !(Date.parse(cert.validFrom) <= time && time <= Date.parse(cert.validTo))) return null
    return { filename: 'agent-hub-ca.pem', pem: cert.toString(), fingerprint: cert.fingerprint256 }
  } catch { return null }
}

function issuedBy(child, parent) {
  return child.checkIssued(parent) && child.verify(parent.publicKey)
}

function matchesListener(certificate, root) {
  const chain = certificate.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || []
  if (!chain.length) return false
  const [leaf, ...intermediates] = chain.map(pem => new X509Certificate(pem))
  let child = leaf
  for (const parent of [...intermediates, root]) {
    if (child.fingerprint256 === root.fingerprint256 || issuedBy(child, root)) return true
    if (!parent.ca || !issuedBy(child, parent)) break
    child = parent
  }
  return false
}

export function configuredPublicCA(tls, certificate) {
  if (!tls?.caFile) return null
  try {
    const source = realpathSync(tls.caFile)
    const info = statSync(source)
    if (info.isFile() && info.size <= MAX_CA_FILE_BYTES && source !== realpathSync(tls.keyFile)) {
      const ca = publicRootCertificate(readFileSync(source))
      if (ca && matchesListener(certificate || readFileSync(tls.certFile), new X509Certificate(ca.pem))) return ca
    }
  } catch {}
  throw fail('invalid-public-ca')
}

export class Hub {
  constructor({ dbPath, adminToken, host = '127.0.0.1', port = 9444, tls, releaseDir, allowInsecure = false, onMailbox = () => {},
    attachmentDir = join(dirname(dbPath), 'attachments'), attachmentSourceDir = join(dirname(dbPath), 'attachment-inbox'),
    allowAttachmentData = process.env.AGENT_HUB_ATTACHMENT_DATA === '1' }) {
    // Read and validate certificate files before opening the task database.
    const listener = (req, res) => this.handleHttp(req, res).catch((e) => {
      if (res.headersSent || res.destroyed) { res.destroy(); return }
      const status = e.code === 'offline' ? 409 : ['attachment-file-too-large', 'attachment-task-too-large'].includes(e.code) ? 413 : 400
      reply(res, status, { ok: false, error: e.code || 'request-failed' })
    })
    const cert = tls ? readFileSync(tls.certFile) : null
    this.publicCA = configuredPublicCA(tls, cert) || (cert && publicRootCertificate(cert))
    this.server = tls
      ? https.createServer({ cert, key: readFileSync(tls.keyFile), minVersion: 'TLSv1.2' }, listener)
      : http.createServer(listener)
    this.store = new Store(dbPath); this.adminToken = adminToken; this.host = host; this.port = port
    this.releaseDir = releaseDir
    this.attachmentDir = resolve(attachmentDir); this.attachmentSourceDir = resolve(attachmentSourceDir)
    this.capabilities = [...attachmentCapabilities(allowAttachmentData), SESSION_ROUTING]
    this.allowInsecure = allowInsecure; this.onMailbox = onMailbox; this.connections = new Map()
    for (const task of this.store.all('tasks').filter((t) => !TERMINAL.has(t.status))) {
      this.store.put('tasks', { ...task, status: 'uncertain', connection_lost: true, reason: 'hub-restarted-awaiting-worker' })
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME })
    this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head))
  }
  async listen() {
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.port, this.host, resolve) })
    this.timer = setInterval(() => {
      for (const c of this.connections.values()) {
        if (Date.now() - c.lastSeen > 45000) { c.ws.terminate(); continue }
        c.ws.ping(); this.flush(c)
      }
      this.notify()
    }, 1000)
    this.timer.unref()
    return this
  }
  notify() { try { Promise.resolve(this.onMailbox()).catch(() => {}) } catch {} }
  health() {
    return {
      ok: true, protocol: VERSION, protocol_version: PROTOCOL_VERSION, ...buildInfo(), runtime: 'harness',
      desktop_worker_profile: DESKTOP_PROFILE, desktop_runtimes: DESKTOP_RUNTIMES, worker_types: ['harness', ...DESKTOP_RUNTIMES],
    }
  }
  bindMaster({ session_id, bot_id, target_id }) {
    for (const [k, v] of Object.entries({ session_id, bot_id, target_id })) requireText(v, k, 256)
    return this.store.put('masters', { id: session_id, session_id, bot_id, target_id })
  }
  createPair(masterId) {
    if (!this.store.get('masters', masterId)) throw fail('master-not-bound')
    const code = secret().slice(0, 12).toUpperCase()
    const record = { id: digest(code), public_id: randomUUID(), master_id: masterId, expires_at: Date.now() + 300000, created_at: now() }
    this.store.transaction(() => { this.store.put('pairs', record); this.store.put('pair_history', record) })
    return { code, expires_in: 300, created_at: record.created_at, pair_id: record.public_id }
  }
  enroll({ code, name, worker_profile, runtime }) {
    requireText(code, 'code', 128); requireText(name, 'name', 100)
    const desktop = worker_profile === DESKTOP_PROFILE && isDesktopRuntime(runtime)
    if (!desktop && (worker_profile !== undefined || runtime !== undefined && runtime !== 'harness')) throw fail('unsupported-worker-profile')
    const pair = this.store.get('pairs', digest(code))
    if (!pair || pair.expires_at < Date.now()) throw fail('invalid-pair-code')
    const id = 'dev_' + randomUUID(); const token = secret()
    const profile = desktop ? { worker_profile, runtime } : {}
    this.store.transaction(() => {
      this.store.put('devices', { id, name, token_hash: digest(token), master_id: pair.master_id, created_at: now(), ...profile })
      this.store.put('pair_history', { ...pair, used_at: now() })
      this.store.remove('pairs', pair.id)
    })
    return { device_id: id, token, ...profile }
  }
  listDevices(masterId) {
    return this.store.all('devices').filter((d) => !d.revoked_at && (!masterId || d.master_id === masterId)).map(({ token_hash, ...d }) => ({
      ...d, last_seen_at: this.connections.get(d.id)?.lastSeen ? new Date(this.connections.get(d.id).lastSeen).toISOString() : d.last_seen_at || null, online: this.isOnline(d.id), endpoints: this.store.all('endpoints').filter((e) => e.device_id === d.id && e.runtime === deviceRuntime(d)).map((e) => ({ ...e, ready: this.isOnline(d.id) && e.ready })),
    }))
  }
  unpairDevice(masterId, deviceId) {
    const device = this.store.get('devices', deviceId)
    if (!device || device.master_id !== masterId) throw fail('unknown-device')
    const previous = this.store.get('device_revocations', deviceId)
    if (previous) return previous
    if (this.store.all('tasks').some((t) => t.device_id === deviceId && !TERMINAL.has(t.status))) throw fail('runtime-has-active-tasks')
    const receipt = { id: deviceId, device_id: deviceId, receipt_id: randomUUID(), revoked_at: now() }
    this.store.transaction(() => {
      this.store.put('devices', { ...device, revoked_at: receipt.revoked_at })
      this.store.put('device_revocations', receipt)
      for (const e of this.store.all('endpoints').filter((e) => e.device_id === deviceId)) this.store.put('endpoints', { ...e, ready: false })
      for (const s of this.store.byPrefix('device_sessions', deviceId + ':')) this.store.remove('device_sessions', s.id)
    })
    const connection = this.connections.get(deviceId)
    this.connections.delete(deviceId)
    connection?.ws.close(4003, 'device unpaired')
    return receipt
  }
  isOnline(id) { const c = this.connections.get(id); return !!c && c.ready && c.ws.readyState === WebSocket.OPEN && Date.now() - c.lastSeen < 45000 }
  ownedEndpoint(masterId, id) {
    const endpoint = this.store.get('endpoints', id)
    const device = endpoint && this.store.get('devices', endpoint.device_id)
    if (!device || device.revoked_at || device.master_id !== masterId) throw fail('unknown-endpoint')
    if (endpoint.runtime !== deviceRuntime(device)) throw fail('worker-profile-mismatch')
    return { endpoint, device }
  }
  dispatch(masterId, input) { return this.#dispatch(masterId, input, false) }
  #dispatch(masterId, { endpoint_id, prompt, attachments = [], return_attachments = false, target_session_id, cwd, codex }, consoleTest) {
    requireText(prompt, 'prompt', 65536)
    const { endpoint, device } = this.ownedEndpoint(masterId, endpoint_id)
    if (codex !== undefined || legacyCodexDispatch({ runtime: endpoint.runtime, prompt })) throw fail('legacy-codex-routing-unsupported')
    if (!this.isOnline(device.id) || !endpoint.ready) throw fail('offline')
    if (!Array.isArray(attachments) || typeof return_attachments !== 'boolean') throw fail('attachment-manifest')
    const connection = this.connections.get(device.id)
    const dynamicSession = target_session_id !== undefined && target_session_id !== null && target_session_id !== ''
      ? requireText(target_session_id, 'target-session-id', 256)
      : null
    const targetCwd = cwd !== undefined && cwd !== null && cwd !== ''
      ? requireText(cwd, 'cwd', 2048)
      : undefined
    if (dynamicSession && (!isDesktopRuntime(endpoint.runtime) || !connection.capabilities?.includes(SESSION_ROUTING))) {
      throw fail('session-routing-unsupported')
    }
    const knownSession = dynamicSession ? this.store.get('device_sessions', `${device.id}:${endpoint.runtime}:${dynamicSession}`) : null
    const effectiveSessionId = dynamicSession || endpoint.session_id
    const effectiveCwd = targetCwd || knownSession?.cwd || undefined
    const supported = connection.capabilities?.includes(ATTACHMENTS)
    const allowData = connection.capabilities?.includes(ATTACHMENT_DATA) && this.capabilities.includes(ATTACHMENT_DATA)
    const requested = attachments.length || return_attachments
    const task = {
      id: 'task_' + randomUUID(), attempt_id: randomUUID(), master_id: masterId, device_id: device.id,
      endpoint_id, runtime: endpoint.runtime, session_id: effectiveSessionId, binding_version: endpoint.binding_version,
      prompt, status: 'dispatched', created_at: now(), business_outcome: 'unassessed',
      ...(dynamicSession ? { target_session_id: dynamicSession } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(consoleTest ? { console_test: true } : {}),
    }
    if (requested && !supported) task.attachment_status = 'unsupported-peer'
    if (requested && supported) {
      const options = { allowData }
      const bundle = readAttachmentSources(this.attachmentSourceDir, attachments, options)
      if (bundle.manifest.length) {
        publishBundle(this.attachmentDir, task.id, 'inputs', bundle, options)
        task.input_attachments = bundle.manifest
      }
      if (return_attachments) task.return_attachments = true
    }
    this.store.transaction(() => {
      this.store.put('tasks', task)
      this.store.enqueue(frame('task.dispatch', {
        runtime: task.runtime, session_id: task.session_id, prompt,
        ...(task.target_session_id ? { target_session_id: task.target_session_id } : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(task.input_attachments ? { attachments: task.input_attachments } : {}),
        ...(task.return_attachments ? { return_attachments: true } : {}),
      }, taskFields(task)))
    })
    this.flush(connection)
    return this.publicTask(task)
  }
  sessionCatalog(masterId) {
    const devices = this.listDevices(masterId)
    const items = []
    for (const device of devices) {
      const runtime = deviceRuntime(device)
      const endpoint = device.endpoints.find((e) => e.runtime === runtime)
      const endpointId = endpoint?.id || `${device.id}:${runtime}`
      const seen = new Set()
      for (const row of this.store.byPrefix('device_sessions', `${device.id}:${runtime}:`)) {
        seen.add(row.session_id)
        items.push({
          device_id: device.id, device_name: device.name, endpoint_id: endpointId, runtime: row.runtime,
          session_id: row.session_id, title: row.title, cwd: row.cwd, keywords: row.keywords || [],
          last_summary: row.last_summary || '', last_active_at: row.last_active_at || null,
          status: device.online ? row.status : 'idle', online: device.online,
          is_default_binding: endpoint?.session_id === row.session_id,
        })
      }
      if (endpoint?.session_id && !seen.has(endpoint.session_id)) {
        items.push({
          device_id: device.id, device_name: device.name, endpoint_id: endpointId, runtime,
          session_id: endpoint.session_id, title: null, cwd: '', keywords: [],
          last_summary: '', last_active_at: device.last_seen_at || null,
          status: 'idle', online: device.online, is_default_binding: true,
        })
      }
    }
    return items
  }
  listSessions(masterId, options = {}) {
    return searchSessionCatalog(this.sessionCatalog(masterId), { ...options, query: '' })
  }
  searchSessions(masterId, options = {}) {
    return searchSessionCatalog(this.sessionCatalog(masterId), options)
  }
  runConsoleTest({ endpoint_id, binding_version }) {
    const endpointId = requireText(endpoint_id, 'endpoint-id', 256)
    const endpoint = this.store.get('endpoints', endpointId)
    const device = endpoint && this.store.get('devices', endpoint.device_id)
    if (!device || device.revoked_at) throw fail('unknown-endpoint')
    if (endpoint.binding_version !== binding_version) throw fail('stale-binding')
    if (this.store.all('tasks').some(task => task.console_test && task.endpoint_id === endpointId && !TERMINAL.has(task.status))) throw fail('test-already-active')
    const task = this.#dispatch(device.master_id, { endpoint_id: endpointId, prompt: CONSOLE_TEST_PROMPT }, true)
    return this.consoleTestStatus(task)
  }
  cancelConsoleTest(id) {
    const task = this.store.get('tasks', requireText(id, 'task-id', 256))
    if (!task?.console_test) throw fail('unknown-test-task')
    if (task.cancel_requested) return this.consoleTestStatus(task)
    return this.consoleTestStatus(this.cancel(task.master_id, task.id))
  }
  consoleTests(devices) {
    const endpointIds = new Set(devices.flatMap(device => device.endpoints.map(endpoint => endpoint.id)))
    const latest = new Map()
    for (const task of this.store.all('tasks').reverse()) {
      if (task.console_test && endpointIds.has(task.endpoint_id) && !latest.has(task.endpoint_id)) latest.set(task.endpoint_id, this.consoleTestStatus(task))
    }
    return [...latest.values()]
  }
  consoleTestStatus(task) {
    const receipt = task.result_message_id && this.store.receipt(task.result_message_id)
    const answer = task.result?.answer?.trim() || ''
    return {
      task_id: task.id, endpoint_id: task.endpoint_id, session_id: task.session_id, status: task.status,
      created_at: task.created_at, cancel_requested: !!task.cancel_requested, connection_lost: !!task.connection_lost,
      reason: task.result?.reason || task.reason || null,
      answer: answer.slice(0, 300), reply_matches: task.status === 'completed' && answer === CONSOLE_TEST_ANSWER,
      receipt: receipt?.payload.persisted === true ? { id: receipt.message_id, persisted: true, received_at: receipt.payload.received_at } : null,
    }
  }
  searchTasks(masterId, options = {}) {
    const { endpoint_id, task_id } = options
    if (endpoint_id) this.ownedEndpoint(masterId, endpoint_id)
    if (task_id) {
      const task = this.task(masterId, task_id)
      if (endpoint_id && task.endpoint_id !== endpoint_id) throw fail('unknown-task')
    }
    return searchTasks(this.store.all('tasks').filter(task => task.master_id === masterId && !task.console_test), options)
  }
  publicTask(task) { const { prompt, request_prompt, ...safe } = task; return safe }
  task(masterId, id) {
    const task = this.store.get('tasks', id)
    if (!task || task.master_id !== masterId) throw fail('unknown-task')
    return this.publicTask(task)
  }
  cancel(masterId, id) {
    const task = this.store.get('tasks', id)
    if (!task || task.master_id !== masterId) throw fail('unknown-task')
    if (TERMINAL.has(task.status)) return this.publicTask(task)
    task.cancel_requested = true
    this.store.transaction(() => { this.store.put('tasks', task); this.store.enqueue(frame('task.cancel', {}, taskFields(task))) })
    this.flush(this.connections.get(task.device_id))
    return this.publicTask(task)
  }
  decision(interactionId, answer) {
    const interaction = this.store.get('interactions', interactionId)
    if (!interaction || interaction.resolved || interaction.decision_pending || interaction.expires_at < Date.now()) throw fail('interaction-not-pending')
    const task = this.store.get('tasks', interaction.task_id)
    if (!task || TERMINAL.has(task.status)) throw fail('interaction-not-pending')
    if (interaction.kind === 'approval' && !['allowed-once', 'rejected'].includes(answer)) throw fail('invalid-decision')
    if (interaction.kind === 'question' && (!answer || !Array.isArray(answer.answers))) throw fail('invalid-answer')
    this.store.transaction(() => {
      this.store.put('interactions', { ...interaction, decision: answer, decision_pending: true })
      this.store.enqueue(frame('task.decision', { interaction_id: interactionId, answer }, taskFields(task)))
    })
    this.flush(this.connections.get(task.device_id))
  }
  upgrade(req, socket, head) {
    const url = new URL(req.url, 'http://localhost')
    const reject = () => { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n') }
    if (url.pathname !== '/v2/worker') return reject()
    if (!this.allowInsecure && !req.socket.encrypted && !isLoopback(req.socket.remoteAddress)) return reject()
    const device = this.store.get('devices', url.searchParams.get('device_id'))
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '')
    if (!device || device.revoked_at || !sameSecret(digest(token), device.token_hash)) return reject()
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.connections.get(device.id)?.ws.close(4001, 'replaced')
      const c = { ws, device, ready: false, lastSeen: Date.now(), attachments: new AttachmentReceiver() }
      this.connections.set(device.id, c)
      ws.on('pong', () => { c.lastSeen = Date.now() })
      ws.on('error', () => {})
      ws.on('message', (raw) => {
        if (this.connections.get(device.id) !== c) return
        try { this.handleMessage(c, parseFrame(raw)) } catch { ws.close(4002, 'invalid message or storage unavailable') }
      })
      ws.on('close', () => {
        if (this.connections.get(device.id) !== c) return
        this.connections.delete(device.id)
        this.store.put('devices', { ...this.store.get('devices', device.id), last_seen_at: now() })
        for (const t of this.store.all('tasks').filter((t) => t.device_id === device.id && !TERMINAL.has(t.status))) {
          this.store.put('tasks', { ...t, connection_lost: true, disconnected_at: now() })
        }
      })
    })
  }
  handleMessage(c, m) {
    c.lastSeen = Date.now()
    if (m.type === 'hello') {
      if (!Array.isArray(m.payload.endpoints) || m.payload.endpoints.length > 2) throw fail('invalid-endpoints')
      const allowedRuntime = deviceRuntime(c.device)
      const desktop = isDesktopRuntime(allowedRuntime)
      if (desktop && (m.payload.worker_profile !== DESKTOP_PROFILE || m.payload.endpoints.length !== 1 || m.payload.endpoints[0]?.runtime !== allowedRuntime)) throw fail('worker-profile-mismatch')
      if (!desktop && m.payload.worker_profile !== undefined) throw fail('worker-profile-mismatch')
      c.capabilities = [
        ...peerCapabilities(m.payload, PROTOCOL_VERSION),
        ...(hasProtocolCapability(m.payload, SESSION_ROUTING, PROTOCOL_VERSION) ? [SESSION_ROUTING] : []),
      ]
      this.store.transaction(() => {
        const device = this.store.get('devices', c.device.id)
        this.store.put('devices', { ...device, capabilities: c.capabilities, protocol_version: m.payload.protocol_version === PROTOCOL_VERSION ? PROTOCOL_VERSION : null })
        for (const old of this.store.all('endpoints').filter((e) => e.device_id === c.device.id)) this.store.put('endpoints', { ...old, ready: false })
        for (const e of m.payload.endpoints) {
          if (!['codex', 'harness', ...(desktop ? ['antigravity'] : [])].includes(e.runtime) || !Number.isSafeInteger(e.binding_version) || e.binding_version < 1) throw fail('invalid-endpoint')
          if (e.ready === true) requireText(e.session_id, 'session', 256)
          const id = c.device.id + ':' + e.runtime
          const previous = this.store.get('endpoints', id)
          if (previous && (e.binding_version < previous.binding_version || (e.binding_version === previous.binding_version && previous.session_id && previous.session_id !== e.session_id))) throw fail('stale-binding')
          this.store.put('endpoints', { id, device_id: c.device.id, runtime: e.runtime, session_id: e.session_id || null, binding_version: e.binding_version, ready: e.runtime === allowedRuntime && e.ready === true, context_reset: e.context_reset === true, unavailable_reason: e.runtime !== allowedRuntime ? 'worker-profile-mismatch' : typeof e.unavailable_reason === 'string' && /^[a-zA-Z0-9_/-]{1,100}$/.test(e.unavailable_reason) ? e.unavailable_reason : null })
        }
      })
      c.ready = true; c.ws.send(JSON.stringify(frame('hello.ready', { protocol_version: PROTOCOL_VERSION, capabilities: this.capabilities, ...(desktop ? { worker_profile: DESKTOP_PROFILE, runtime: allowedRuntime } : {}) })))
      // A task dispatch never waits in the Hub for an offline device to reconnect.
      for (const pending of this.store.pending().filter((p) => p.type === 'task.dispatch')) {
        const t = this.store.get('tasks', pending.task_id)
        if (t?.device_id === c.device.id && t.connection_lost) {
          this.store.put('tasks', { ...t, status: 'uncertain', reason: 'dispatch-requires-reconciliation' })
          continue
        }
      }
      this.flush(c); return
    }
    if (!c.ready) throw fail('hello-required')
    if (m.type === 'connection.check') {
      requireText(m.payload.nonce, 'nonce', 100)
      c.ws.send(JSON.stringify(frame('connection.checked', { nonce: m.payload.nonce, device_id: c.device.id }))); return
    }
    if (m.type === SESSIONS_SYNC_TYPE) {
      const runtime = m.payload.runtime
      if (runtime !== deviceRuntime(c.device) || !isDesktopRuntime(runtime)) throw fail('worker-profile-mismatch')
      if (!Array.isArray(m.payload.sessions) || m.payload.sessions.length > MAX_SYNC_SESSIONS) throw fail('invalid-session-summary')
      const normalized = m.payload.sessions.map((entry) => normalizeSessionSummary(entry, runtime))
      const prefix = `${c.device.id}:${runtime}:`
      this.store.transaction(() => {
        const keep = new Set()
        for (const entry of normalized) {
          const id = prefix + entry.session_id
          keep.add(id)
          this.store.put('device_sessions', { id, device_id: c.device.id, endpoint_id: `${c.device.id}:${runtime}`, ...entry, synced_at: now() })
        }
        for (const old of this.store.byPrefix('device_sessions', prefix)) {
          if (!keep.has(old.id)) this.store.remove('device_sessions', old.id)
        }
      })
      return
    }
    const task = this.store.get('tasks', m.task_id)
    if (!matchesTask(task, m) || task.device_id !== c.device.id) throw fail('task-mismatch')
    if (m.type === CHUNK_TYPE) {
      if (task.return_attachments && !TERMINAL.has(task.status) && c.capabilities.includes(ATTACHMENTS)) {
        c.attachments.push(m, attachmentBytes(task.input_attachments))
      }
      return
    }
    if (m.type === 'ack') {
      const acknowledged = this.store.acknowledge(m, pending => {
        if (pending.type === 'task.decision' && !isDesktopRuntime(task.runtime)) {
          const interaction = this.store.get('interactions', pending.payload.interaction_id)
          if (interaction) this.store.put('interactions', { ...interaction, resolved: true, decision_pending: false })
        }
        if (pending.type === 'task.dispatch' && !TERMINAL.has(task.status) &&
            c.capabilities?.includes(ATTACHMENTS) && (pending.payload.attachments || pending.payload.return_attachments) && m.payload.attachment_error !== undefined) {
          const result = resultOnly({ status: 'failed', reason: peerAttachmentError(m.payload.attachment_error) })
          result.attachment_error = result.reason
          this.persistResult(task, result, m.message_id)
        }
      })
      if (acknowledged && m.payload.attachment_error) this.notify()
      return
    }
    const previous = this.store.receipt(m.message_id)
    if (previous) { if (!matchesTask(task, previous)) throw fail('receipt-mismatch'); c.ws.send(JSON.stringify(previous)); return }
    const ack = frame('ack', { ack_id: m.message_id, persisted: true, received_at: now() }, taskFields(task))
    this.store.transaction(() => {
      if (m.type === 'task.state') {
        if (!['accepted', 'starting', 'running', 'uncertain'].includes(m.payload.status)) throw fail('invalid-task-state')
        const rank = { dispatched: 0, accepted: 1, starting: 2, running: 3, uncertain: 4 }
        if (!TERMINAL.has(task.status) && (rank[m.payload.status] >= (rank[task.status] ?? 0) || (task.status === 'uncertain' && m.payload.status === 'running' && m.payload.native_turn_id))) {
          const reason = m.payload.status === 'uncertain' && typeof m.payload.reason === 'string' && /^[a-zA-Z0-9_/-]{1,100}$/.test(m.payload.reason) ? m.payload.reason : undefined
          this.store.put('tasks', { ...task, status: m.payload.status, reason, connection_lost: false, native_turn_id: typeof m.payload.native_turn_id === 'string' ? m.payload.native_turn_id : task.native_turn_id })
          if (!task.console_test && m.payload.status === 'uncertain' && (!this.store.get('mailbox', task.id) || task.status !== 'uncertain')) this.store.put('mailbox', { id: task.id, task_id: task.id, master_id: task.master_id, state: 'pending', created_at: now() })
        }
      } else if (m.type === 'task.result') {
        if (!TERMINAL.has(task.status)) {
          const result = resultOnly(m.payload)
          result.artifacts = result.artifacts.map((a) => ({ ...a, device_id: task.device_id }))
          this.receiveResultAttachments(c, task, m, result, ack)
          this.persistResult(task, result, m.message_id)
        }
      } else if (m.type === 'task.interaction') {
        if (!TERMINAL.has(task.status)) {
          const p = m.payload
          if (!['approval', 'question'].includes(p.kind)) throw fail('invalid-interaction')
          requireText(p.interaction_id, 'interaction-id', 200)
          const id = task.id + ':' + p.interaction_id
          if (!this.store.get('interactions', id)) {
            const interaction = { id, native_id: p.interaction_id, task_id: task.id, master_id: task.master_id, kind: p.kind, expires_at: Date.now() + 3600000, resolved: false }
            if (p.kind === 'approval') {
              interaction.tool_name = requireText(p.tool_name, 'tool-name', 200)
              if (!p.arguments || typeof p.arguments !== 'object' || Buffer.byteLength(JSON.stringify(p.arguments)) > 12000) throw fail('invalid-approval-arguments')
              interaction.arguments = p.arguments
            } else {
              if (!Array.isArray(p.questions) || p.questions.length < 1 || p.questions.length > 5) throw fail('invalid-questions')
              interaction.questions = p.questions.map((q) => ({ id: requireText(q.id, 'question-id', 100), question: requireText(q.question, 'question', 3000), options: Array.isArray(q.options) ? q.options.slice(0, 10).map((o) => ({ label: requireText(o.label, 'option', 300), description: typeof o.description === 'string' ? o.description.slice(0, 1000) : '' })) : [], multiSelect: q.multiSelect === true }))
            }
            this.store.put('interactions', interaction)
            this.store.put('tasks', { ...task, status: p.kind === 'approval' ? 'waiting_approval' : 'waiting_input' })
          }
        }
      } else if (m.type === 'task.interaction-resolved') {
        const id = task.id + ':' + m.payload.interaction_id; const i = this.store.get('interactions', id)
        if (i) this.store.put('interactions', { ...i, resolved: true, decision_pending: false })
        if (!TERMINAL.has(task.status)) this.store.put('tasks', { ...task, status: 'running' })
      } else if (m.type === 'task.answer-rejected' && isDesktopRuntime(task.runtime)) {
        const i = this.store.get('interactions', m.payload.interaction_id)
        if (i?.task_id === task.id && i.kind === 'question' && i.decision_pending && !i.resolved && !TERMINAL.has(task.status)) {
          this.store.put('interactions', { ...i, decision: null, decision_pending: false })
          const id = 'interaction:' + i.id + ':' + m.message_id
          if (!task.console_test) this.store.put('mailbox', { id, interaction_id: i.id, task_id: task.id, master_id: task.master_id, state: 'pending', reason: 'invalid-answer', created_at: now() })
        }
      } else throw fail('unknown-message')
      this.store.received(m, ack)
    })
    c.ws.send(JSON.stringify(ack)); this.notify()
  }
  persistResult(task, result, messageId) {
    const finished = { ...task, status: result.status, result, result_message_id: messageId, finished_at: now(), connection_lost: false }
    this.store.put('tasks', finished)
    if (!task.console_test) {
      this.store.put('mailbox', { id: task.id, task_id: task.id, master_id: task.master_id, state: 'pending', revision: messageId, created_at: now() })
      ensureTaskNotice(this.store, finished)
    }
    for (const i of this.store.all('interactions').filter((i) => i.task_id === task.id && !i.resolved)) this.store.put('interactions', { ...i, resolved: true })
  }
  receiveResultAttachments(c, task, message, result, ack) {
    if (message.payload.attachments === undefined && message.payload.attachment_error === undefined) { c.attachments?.reset(); return }
    try {
      if (!c.capabilities?.includes(ATTACHMENTS)) throw fail('attachment-not-negotiated')
      const remoteError = message.payload.attachment_error
      if (remoteError !== undefined) throw fail(peerAttachmentError(remoteError))
      if (!task.return_attachments) throw fail('attachment-not-requested')
      const options = { used: attachmentBytes(task.input_attachments), allowData: this.capabilities.includes(ATTACHMENT_DATA) && c.capabilities.includes(ATTACHMENT_DATA) }
      const bundle = c.attachments.take(message, options)
      result.attachments = publishBundle(this.attachmentDir, task.id, 'results', bundle, options)
    } catch (error) {
      c.attachments?.reset()
      result.attachment_error = ack.payload.attachment_error = attachmentError(error)
    }
  }
  flush(c) {
    if (!c || !c.ready || c.ws.readyState !== WebSocket.OPEN) return
    for (const m of this.store.pending()) {
      const task = this.store.get('tasks', m.task_id)
      if (task?.device_id !== c.device.id) continue
      if (m.type === 'task.dispatch' && (task.runtime !== deviceRuntime(c.device) || task.connection_lost || task.status !== 'dispatched' || legacyCodexDispatch(m.payload))) continue
      if (c.ws.bufferedAmount > MAX_WIRE_FRAME) break
      sendAttachmentMessage(value => c.ws.send(JSON.stringify(value)), m, this.attachmentDir, 'inputs', this.capabilities.filter(capability => c.capabilities?.includes(capability)))
    }
  }
  async handleHttp(req, res) {
    const u = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && u.pathname === '/health') return reply(res, 200, this.health())
    if (this.releaseDir && await serveRelease(req, res, this.releaseDir)) return
    if (!this.allowInsecure && !req.socket.encrypted && !isLoopback(req.socket.remoteAddress)) return reply(res, 403, { ok: false, error: 'https-required' })
    if (req.method === 'POST' && u.pathname === '/v2/enroll') return reply(res, 200, { ok: true, ...this.enroll(await body(req)) })
    if (req.method === 'POST' && u.pathname === '/v2/device/unpair') {
      const input = await body(req), device = this.store.get('devices', input.device_id)
      const token = String(req.headers.authorization || '').replace(/^Bearer /, '')
      if (!device || !sameSecret(digest(token), device.token_hash)) return reply(res, 401, { ok: false, error: 'unauthorized' })
      // A revoked token can only retrieve the same durable revocation receipt.
      return reply(res, 200, { ok: true, receipt: this.unpairDevice(device.master_id, device.id) })
    }
    // Direct public listeners expose enrollment and worker transport; management stays local.
    if (!isLoopback(req.socket.remoteAddress)) return reply(res, 403, { ok: false, error: 'local-admin-only' })
    if (!this.adminToken || !sameSecret(String(req.headers.authorization || ''), 'Bearer ' + this.adminToken)) return reply(res, 401, { ok: false })
    const b = req.method === 'POST' ? await body(req) : {}
    if (req.method === 'POST' && u.pathname === '/v2/master') return reply(res, 200, { ok: true, master: this.bindMaster(b) })
    if (req.method === 'POST' && u.pathname === '/v2/pair') return reply(res, 200, { ok: true, ...this.createPair(b.master_id) })
    if (req.method === 'GET' && u.pathname === '/v2/devices') return reply(res, 200, { ok: true, devices: this.listDevices(u.searchParams.get('master_id')) })
    if (req.method === 'POST' && u.pathname === '/v2/task/dispatch') return reply(res, 200, { ok: true, task: this.dispatch(b.master_id, b) })
    if (req.method === 'GET' && u.pathname === '/v2/task/attachment') {
      const task = this.task(u.searchParams.get('master_id'), u.searchParams.get('task_id'))
      const file = task.result?.attachments?.find(entry => entry.name === u.searchParams.get('name'))
      if (!file) return reply(res, 404, { ok: false, error: 'attachment-file-missing' })
      const { bytes } = readPublishedBundle(this.attachmentDir, task.id, 'results', [file], { allowData: true })
      res.writeHead(200, {
        'Content-Type': file.mime === 'text/html' ? 'application/octet-stream' : file.mime,
        'Content-Length': bytes.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
      })
      res.end(bytes); return
    }
    return reply(res, 404, { ok: false, error: 'not-found' })
  }
  async close() {
    this.closing = true
    clearInterval(this.timer)
    const connections = [...this.connections.values()]
    this.connections.clear()
    for (const c of connections) c.ws.terminate()
    await new Promise((r) => this.wss.close(r))
    await new Promise((r) => this.server.close(r))
    this.store.close()
  }
}
