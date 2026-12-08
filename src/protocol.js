import { randomUUID } from 'node:crypto'
import { fail, requireText } from './util.js'
import { CHUNK_BYTES, CHUNK_TYPE } from './attachments.js'

// Older peers require the integer frame envelope even after feature negotiation.
export const VERSION = 2
export const PROTOCOL_VERSION = '5.0.0'
export const SESSION_ROUTING = 'session-routing'
export const SESSIONS_SYNC_TYPE = 'worker.sessions.sync'
export const MAX_SYNC_SESSIONS = 100
export const MAX_FRAME = 256 * 1024
export const MAX_WIRE_FRAME = Math.ceil(CHUNK_BYTES / 3) * 4 + 4096
export const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
export const ACTIVE = new Set(['accepted', 'starting', 'running', 'waiting_approval', 'waiting_input', 'uncertain'])
export const SESSION_STATUSES = new Set(['idle', 'running', 'uncertain'])

export function hasProtocolCapability(payload, capability, protocolVersion = PROTOCOL_VERSION) {
  return payload?.protocol_version === protocolVersion && Array.isArray(payload.capabilities) && payload.capabilities.includes(capability)
}

export function normalizeSessionSummary(entry, runtime) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw fail('invalid-session-summary')
  const session_id = requireText(entry.session_id, 'session-id', 256)
  const effectiveRuntime = runtime || requireText(entry.runtime, 'runtime', 32)
  if (entry.runtime !== undefined && entry.runtime !== effectiveRuntime) throw fail('invalid-session-summary')
  const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim().slice(0, 256) : null
  const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim().slice(0, 2048) : ''
  const keywords = Array.isArray(entry.keywords)
    ? [...new Set(entry.keywords.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim().slice(0, 64)))].slice(0, 24)
    : []
  const last_summary = typeof entry.last_summary === 'string' && entry.last_summary.trim() ? entry.last_summary.trim().slice(0, 240) : ''
  const last_active_at = typeof entry.last_active_at === 'string' && entry.last_active_at.trim() ? entry.last_active_at.trim().slice(0, 64) : null
  const status = SESSION_STATUSES.has(entry.status) ? entry.status : 'idle'
  return { session_id, runtime: effectiveRuntime, title, cwd, keywords, last_summary, last_active_at, status }
}
export function frame(type, payload = {}, fields = {}) {
  return { version: VERSION, message_id: randomUUID(), type, ...fields, payload }
}
export function parseFrame(raw) {
  const size = Buffer.byteLength(raw)
  if (size > MAX_WIRE_FRAME) throw fail('frame-too-large')
  const m = JSON.parse(String(raw))
  if (!m || m.version !== VERSION) throw fail('protocol-version')
  if (size > MAX_FRAME && m.type !== CHUNK_TYPE) throw fail('frame-too-large')
  requireText(m.message_id, 'message-id', 128)
  requireText(m.type, 'message-type', 80)
  if (!m.payload || typeof m.payload !== 'object' || Array.isArray(m.payload)) throw fail('invalid-payload')
  return m
}
export function taskFields(task) {
  return { task_id: task.id, attempt_id: task.attempt_id, binding_version: task.binding_version }
}
export function matchesTask(task, m) {
  return task && task.id === m.task_id && task.attempt_id === m.attempt_id && task.binding_version === m.binding_version
}
export function legacyCodexDispatch(payload) {
  return payload.codex_call !== undefined || payload.codex_request !== undefined ||
    (payload.runtime === 'harness' && typeof payload.prompt === 'string' && payload.prompt.startsWith('【Codex 调用策略】\n通过当前机器的 Harness '))
}
export function resultOnly(value = {}) {
  const status = TERMINAL.has(value.status) ? value.status : 'failed'
  const result = { status, business_outcome: 'unassessed', answer: typeof value.answer === 'string' ? value.answer.slice(0, 32768) : '', verification: [], artifacts: [] }
  if (typeof value.reason === 'string' && /^[a-zA-Z0-9_/-]{1,100}$/.test(value.reason)) result.reason = value.reason
  if (Number.isInteger(value.exit_code)) result.exit_code = value.exit_code
  if (value.execution_summary && typeof value.execution_summary === 'object') {
    const s = value.execution_summary
    result.execution_summary = {
      command_count: Number.isSafeInteger(s.command_count) && s.command_count >= 0 ? s.command_count : 0,
      failed_commands: Number.isSafeInteger(s.failed_commands) && s.failed_commands >= 0 ? s.failed_commands : 0,
      exit_codes: Array.isArray(s.exit_codes) ? s.exit_codes.filter(Number.isInteger).slice(0, 100) : [],
    }
  }
  // These are summaries and references explicitly produced for this task, never native log objects.
  if (Array.isArray(value.verification)) result.verification = value.verification.filter((x) => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, 1000))
  if (Array.isArray(value.artifacts)) result.artifacts = value.artifacts.filter((x) => x && typeof x.path === 'string').slice(0, 30).map((x) => ({ path: x.path.slice(0, 2000), ...(typeof x.title === 'string' ? { title: x.title.slice(0, 200) } : {}) }))
  return result
}
