import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { fail } from '../util.js'

const limit = 8 * 1024 * 1024
const messageText = (content) => Array.isArray(content) ? content.map(item => item.text || '').join('\n') : ''
const normalize = text => String(text ?? '').replaceAll('\r\n', '\n')

// Read complete appended records from the one verified rollout. Never scan other chats for a reply.
export function readRollout(path, offset) {
  const fd = openSync(path, 'r')
  try {
    const stats = fstatSync(fd)
    const start = offset ?? Math.max(0, stats.size - limit)
    if (!stats.isFile() || start > stats.size || stats.size - start > limit) throw fail('codex-rollout-out-of-range')
    const buffer = Buffer.alloc(stats.size - start)
    const count = readSync(fd, buffer, 0, buffer.length, start)
    const lines = buffer.subarray(0, count).toString('utf8').split('\n')
    const partial = lines.pop() !== '' || count !== buffer.length
    if (start && offset === undefined) lines.shift()
    const events = lines.filter(line => line.trim()).map(line => JSON.parse(line.replace(/^\uFEFF/, '')))
    return { events, size: stats.size, partial, identity: String(stats.ino) }
  } finally { closeSync(fd) }
}

export function rolloutState(events) {
  const open = new Set()
  let ended = false
  for (const event of events) {
    const p = event.payload
    if (event.type !== 'event_msg' || !p?.turn_id) continue
    if (p.type === 'task_started') open.add(p.turn_id)
    if (['task_complete', 'turn_aborted'].includes(p.type)) { open.delete(p.turn_id); ended = true }
  }
  return open.size ? 'active' : ended ? 'idle' : 'unknown'
}

export function rolloutReply(events, sent) {
  let current, turn, matched = false, finalText = ''
  for (const event of events) {
    const p = event.payload || {}
    const kind = event.type === 'event_msg' ? p.type : null
    if (kind === 'task_started' && p.turn_id) {
      if (turn && p.turn_id !== turn) return { turn }
      current = p.turn_id
      if (matched) turn ||= current
    }
    const user = kind === 'user_message' ? p.message
      : event.type === 'response_item' && p.type === 'message' && p.role === 'user' ? messageText(p.content) : null
    if (user !== null && user !== undefined) {
      if (normalize(user) === normalize(sent)) {
        matched = true
        turn ||= p.turn_id || current
      } else if (matched) return { turn }
    }
    if (!turn) continue
    if (event.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer') finalText = messageText(p.content)
    if (p.turn_id !== turn) continue
    if (kind === 'turn_aborted') return { turn, status: 'interrupted', reason: 'codex-desktop-turn-aborted' }
    if (kind === 'task_complete') {
      const answer = typeof p.last_agent_message === 'string' && p.last_agent_message.trim() ? p.last_agent_message : finalText
      return answer.trim() ? { turn, status: 'completed', answer } : { turn, status: 'failed', reason: 'codex-desktop-no-final-reply' }
    }
  }
  return { turn }
}
