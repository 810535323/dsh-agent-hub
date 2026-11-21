import { execFile } from 'node:child_process'
import { closeSync, openSync, readSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { fail } from '../util.js'
import { attachmentPrompt } from '../attachments.js'
import { readRollout, rolloutReply, rolloutState } from './codex-rollout.js'

const bridge = fileURLToPath(new URL('./codex-gui-bridge.ps1', import.meta.url))
const bucket = 'codex_desktop_submissions'
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const directoryKey = path => String(path ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
const failed = reason => ({ status: 'failed', reason, answer: reason })

function invokeBridge(input, signal) {
  const executable = input.action === 'probe' ? 'powershell.exe' : 'pwsh.exe'
  return new Promise((resolve, reject) => {
    const proc = execFile(executable, ['-NoProfile', '-NonInteractive', '-STA', '-File', bridge], {
      encoding: 'utf8', windowsHide: true, cwd: dirname(bridge), signal, timeout: 30000, maxBuffer: 8192,
    }, (error, stdout) => {
      if (error) { reject(fail(error.code === 'ENOENT' ? 'codex-desktop-powershell-unavailable' : 'codex-desktop-bridge-unavailable')); return }
      try { resolve(JSON.parse(stdout)) } catch { reject(fail('codex-desktop-invalid-response')) }
    })
    proc.stdin.on('error', () => {})
    proc.stdin.end(JSON.stringify(input), 'utf8')
  })
}

function threads(home, id) {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
  try {
    const select = "SELECT id, rollout_path, cwd, trim(COALESCE(NULLIF(name,''), title)) AS title, updated_at FROM threads WHERE archived=0"
    return id ? db.prepare(select + ' AND id=?').all(id) : db.prepare(select + ' ORDER BY updated_at DESC').all()
  } finally { db.close() }
}

function snapshot(thread) {
  if (!isAbsolute(thread.rollout_path) || !isAbsolute(thread.cwd)) throw fail('codex-desktop-invalid-session')
  const first = readRolloutHeader(thread.rollout_path)
  if (first?.type !== 'session_meta' || first.payload?.id !== thread.id || directoryKey(first.payload.cwd) !== directoryKey(thread.cwd)) throw fail('codex-desktop-session-mismatch')
  return readRollout(thread.rollout_path)
}

function readRolloutHeader(path) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(256 * 1024)
    const count = readSync(fd, buffer)
    const end = buffer.subarray(0, count).indexOf(10)
    if (end === -1) return null
    return JSON.parse(buffer.subarray(0, end).toString('utf8').replace(/^\uFEFF/, ''))
  } finally { closeSync(fd) }
}

function stateOf(log) { return log.partial ? 'unknown' : rolloutState(log.events) }
function metadata(thread, state) {
  return { session_id: thread.id, title: thread.title, cwd: thread.cwd, state }
}

export class CodexDesktop {
  constructor(store, { platform = process.platform, home = process.env.CODEX_HOME || join(homedir(), '.codex'), invoke = invokeBridge, timeout = 300000, poll = 2000 } = {}) {
    Object.assign(this, { store, platform, home, invoke, timeout, poll })
    this.active = new Map()
  }
  submission(task) { return this.store.get(bucket, task.id + ':' + task.attempt_id) }
  cancel(task) {
    const controller = this.active.get(task.id)
    if (this.submission(task)) return 'requires-local-stop'
    if (!controller) return null
    controller.abort()
    return 'cancelled-before-submit'
  }
  close() { for (const controller of this.active.values()) controller.abort() }
  async run(task, hooks) {
    const call = task.codex_call
    if (this.platform !== 'win32' || !['search', 'resume'].includes(call?.mode)) return null
    const previous = this.submission(task)
    if (previous) {
      const finished = await this.reconcile(task)
      if (finished) return finished
      throw fail('codex-desktop-send-unconfirmed')
    }
    if (this.active.has(task.id)) throw fail('codex-desktop-send-unconfirmed')
    const controller = new AbortController()
    this.active.set(task.id, controller)
    const signal = controller.signal
    try {
      const probe = await this.invoke({ action: 'probe' }, signal)
      if (signal.aborted) return { status: 'cancelled' }
      if (probe.state === 'absent') return null
      if (probe.state !== 'present') return failed('codex-desktop-window-unavailable')
      if (call.mode === 'search') return this.search(call)
      return await this.send(task, hooks, signal)
    } catch (error) {
      if (this.submission(task)) throw fail('codex-desktop-send-unconfirmed')
      if (signal.aborted) return { status: 'cancelled' }
      return failed(/^codex-[a-z-]+$/.test(error.code) ? error.code : 'codex-desktop-session-unavailable')
    } finally { this.active.delete(task.id) }
  }
  search(call) {
    const found = threads(this.home, call.session_id)
    const query = String(call.query || '').toLowerCase()
    const candidates = found
      .filter(row => idPattern.test(row.id) && row.title && isAbsolute(row.cwd) && (!call.project_path || directoryKey(row.cwd) === directoryKey(call.project_path)))
      .filter(row => call.session_id || query.includes(row.id) || query.includes(row.title.toLowerCase()) ||
        (call.project_path && directoryKey(row.cwd) === directoryKey(call.project_path)) ||
        (basename(row.cwd).length >= 3 && query.includes(basename(row.cwd).toLowerCase())))
    if (candidates.length > 20) return failed('codex-desktop-search-too-broad')
    return { status: 'completed', answer: JSON.stringify({ codex_session_search: { available: true, candidates: candidates.map(thread => {
      let state = 'unknown'
      try { state = stateOf(snapshot(thread)) } catch {}
      return metadata(thread, state)
    }) } }) }
  }
  async send(task, hooks, signal) {
    const { session_id, project_path } = task.codex_call
    if (!idPattern.test(session_id) || !isAbsolute(project_path || '') || typeof task.codex_request !== 'string' || !task.codex_request.trim()) return failed('codex-desktop-invalid-request')
    const [thread] = threads(this.home, session_id)
    if (!thread || directoryKey(thread.cwd) !== directoryKey(project_path) || !thread.title) return failed('codex-desktop-session-mismatch')
    if (threads(this.home).filter(row => row.title?.toLowerCase() === thread.title.toLowerCase()).length !== 1) return failed('codex-desktop-ambiguous-title')
    const log = snapshot(thread)
    const state = stateOf(log)
    if (state !== 'idle') return failed(state === 'active' ? 'codex-desktop-busy' : 'codex-desktop-state-unknown')
    if (signal.aborted) return { status: 'cancelled' }
    const message = '【Agent Hub ' + randomUUID() + '】\n' + task.codex_request + attachmentPrompt(task)
    const submission = { id: task.id + ':' + task.attempt_id, thread, offset: log.size, identity: log.identity, message }
    // Persist before the UI call. A crash or timeout after this write can only trigger read-only reconciliation.
    this.store.put(bucket, submission)
    const response = await this.invoke({ action: 'send', session_id: thread.id, title: thread.title, project: basename(thread.cwd), path: thread.rollout_path, offset: log.size, message }, signal)
    if (response.state === 'blocked') {
      const result = failed(/^codex-desktop-[a-z-]+$/.test(response.reason) ? response.reason : 'codex-desktop-ui-blocked')
      this.store.put(bucket, { ...submission, result })
      return result
    }
    const deadline = Date.now() + this.timeout
    let announced
    do {
      const reply = this.readReply(submission)
      if (reply.turn && reply.turn !== announced) { announced = reply.turn; hooks.started?.(reply.turn) }
      if (reply.status) return this.finish(submission, reply)
      if (response.state !== 'invoked' || signal.aborted) break
      await delay(this.poll, undefined, { signal })
    } while (Date.now() < deadline && !signal.aborted)
    throw fail('codex-desktop-send-unconfirmed')
  }
  readReply(submission) {
    const log = readRollout(submission.thread.rollout_path, submission.offset)
    if (log.identity !== submission.identity) throw fail('codex-rollout-replaced')
    return rolloutReply(log.events, submission.message)
  }
  finish(submission, reply) {
    const result = {
      status: reply.status, ...(reply.reason ? { reason: reply.reason } : {}),
      answer: JSON.stringify({ answer: (reply.answer || reply.reason || '').slice(0, 4000), codex_session: metadata(submission.thread, 'idle'), verification: ['Codex desktop turn: ' + reply.turn] }),
    }
    this.store.put(bucket, { ...submission, result })
    return result
  }
  async reconcile(task) {
    const submission = this.submission(task)
    if (!submission || this.active.has(task.id)) return null
    if (submission.result) return submission.result
    const reply = this.readReply(submission)
    return reply.status ? this.finish(submission, reply) : null
  }
}
