import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Rpc } from '../../rpc.js'
import { fail } from '../../util.js'

const maxLine = 8 * 1024 * 1024
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function executable(bin) {
  if (bin !== 'agy') return bin
  const home = homedir()
  const installed = process.platform === 'win32'
    ? [join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'), join(home, '.gemini', 'bin', 'agy.exe')]
    : [join(home, '.local', 'bin', 'agy')]
  return installed.find(path => existsSync(path)) || bin
}

function acpError(error) {
  switch (error.rpcError?.code) {
    case -32000: return fail('antigravity-auth-required')
    case -32002: return fail('antigravity-session-unavailable')
    default: return fail(error.rpcError ? 'antigravity-acp-error' : error.code === 'rpc-timeout' ? 'antigravity-acp-timeout' : 'antigravity-acp-unavailable')
  }
}

export class AntigravityAcp {
  constructor({ bin, cwd, spawnProcess = spawn, timeout, onSend, onMessage }) {
    try {
      this.child = spawnProcess(executable(bin), ['acp'], { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch { throw fail('antigravity-acp-unavailable') }
    this.closed = false
    this.buffer = ''
    this.rpc = new Rpc(message => {
      const sent = onSend(this, message)
      this.write(message)
      sent?.()
    }, { timeout })
    this.exited = new Promise(resolve => this.child.once('close', () => { this.disconnect(); resolve() }))
    this.child.on('error', () => this.disconnect())
    this.child.stdin.on('error', () => this.disconnect())
    this.child.stdout.on('error', () => this.disconnect())
    this.child.stdout.on('end', () => this.disconnect())
    this.child.stdout.setEncoding('utf8').on('data', chunk => {
      if (this.closed) return
      const lines = (this.buffer + chunk).split('\n')
      this.buffer = lines.pop()
      try {
        if (this.buffer.length > maxLine) throw fail('antigravity-invalid-acp-frame')
        for (const line of lines) {
          if (line.length > maxLine) throw fail('antigravity-invalid-acp-frame')
          const message = JSON.parse(line)
          if (!object(message) || message.jsonrpc !== '2.0' || (Object.hasOwn(message, 'method') && typeof message.method !== 'string')) throw fail('antigravity-invalid-acp-frame')
          onMessage(this, message)
          if (!Object.hasOwn(message, 'method')) {
            const hasResult = Object.hasOwn(message, 'result')
            const hasError = Object.hasOwn(message, 'error')
            if (hasResult === hasError || (hasError && (!object(message.error) || !Number.isInteger(message.error.code) || typeof message.error.message !== 'string'))) throw fail('antigravity-invalid-acp-frame')
            // Preserve only the numeric code from native errors.
            this.rpc.receive(hasError ? { id: message.id, error: { code: message.error.code } } : message)
          }
        }
      } catch { void this.close() }
    })
  }

  async request(method, params, timeout) {
    try { return await this.rpc.request(method, params, timeout) }
    catch (error) { throw acpError(error) }
  }

  write(message) {
    if (this.closed || !this.child.stdin.writable) throw fail('antigravity-acp-unavailable')
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  notify(method, params) { this.write({ method, params }) }
  respond(id, result) { this.write({ id, result }) }
  reject(id, code, message) { this.write({ id, error: { code, message } }) }

  disconnect() {
    if (this.closed) return
    this.closed = true
    this.rpc.close()
  }

  close() {
    return this.closing ??= this.closeOnce()
  }

  async closeOnce() {
    this.disconnect()
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill(), 1000)
    try { await this.exited }
    finally { clearTimeout(timer) }
  }
}
