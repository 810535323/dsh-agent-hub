import { fail } from '../../util.js'

function rpcError(method, value) {
  // Native error details can contain prompts, paths and credentials.
  const message = typeof value?.message === 'string' ? value.message : ''
  if (/already has an active writer|already open in another app|thread.{0,60}(?:is locked|busy)/i.test(message)) return fail('codex-session-busy')
  if (['thread/read', 'thread/resume'].includes(method) && /not found|no rollout found|unknown thread/i.test(message)) return fail('codex-session-not-found')
  if (value?.code === -32601) return fail('codex-app-server-method-unavailable')
  return fail('codex-app-server-request-rejected')
}

export class CodexRpc {
  constructor(child, { timeoutMs, maxLineBytes, receive, disconnect }) {
    this.child = child
    this.timeoutMs = timeoutMs
    this.maxLineBytes = maxLineBytes
    this.receive = receive
    this.disconnect = disconnect
    this.sequence = 0
    this.pending = new Map()
    this.chunks = []
    this.lineBytes = 0
    this.exited = new Promise((resolve) => child.once('close', resolve))
    child.once('error', () => this.stop(fail('codex-app-server-unavailable')))
    child.once('close', () => this.stop(fail('codex-app-server-disconnected')))
    child.stdin.on('error', () => this.stop(fail('codex-app-server-disconnected')))
    child.stdout.on('error', () => this.stop(fail('codex-app-server-disconnected')))
    child.stdout.on('data', (chunk) => {
      try { this.consume(chunk) }
      catch (error) { this.stop(error?.code ? error : fail('codex-app-server-invalid-frame')) }
    })
    // Codex diagnostics stay on this machine and are discarded by the adapter.
    child.stderr.resume()
  }

  consume(chunk) {
    let start = 0
    while (start < chunk.length && !this.closed) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      this.lineBytes += end - start
      if (this.lineBytes > this.maxLineBytes) throw fail('codex-app-server-frame-too-large')
      if (end > start) this.chunks.push(chunk.subarray(start, end))
      if (newline === -1) return
      const bytes = this.lineBytes
      const line = Buffer.concat(this.chunks, bytes).toString('utf8').trim()
      this.lineBytes = 0
      this.chunks = []
      if (line) this.handle(JSON.parse(line), bytes)
      start = end + 1
    }
  }

  handle(message, bytes) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw fail('codex-app-server-invalid-frame')
    if (typeof message.method === 'string') return this.receive(message, bytes)
    const request = this.pending.get(message.id)
    if (!request) return
    if (Object.hasOwn(message, 'error')) {
      request.reject(rpcError(request.method, message.error))
    } else if (Object.hasOwn(message, 'result')) {
      // A result and its first notifications may arrive in the same stdout chunk.
      try { request.confirm?.(message.result) }
      catch (error) { request.reject(error); throw error }
      request.resolve(message.result)
    } else {
      throw fail('codex-app-server-invalid-frame')
    }
    clearTimeout(request.timer)
    this.pending.delete(message.id)
  }

  request(method, params, confirm) {
    if (this.closed) return Promise.reject(this.closed)
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(fail('codex-app-server-timeout')), this.timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer, confirm })
      this.send({ id, method, params }).catch((error) => this.stop(error))
    })
  }

  send(message) {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) reject(fail('codex-app-server-disconnected'))
        else resolve()
      })
    })
  }

  stop(error = fail('codex-app-server-disconnected')) {
    if (this.closed) return
    this.closed = error
    for (const { timer, reject } of this.pending.values()) { clearTimeout(timer); reject(error) }
    this.pending.clear()
    this.chunks = []
    this.child.stdin.destroy()
    this.child.kill()
    this.disconnect(error)
  }
}
