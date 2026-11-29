import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { desktopWorkerHome } from '../installation.js'
import { pairDesktopWorker, preflightDesktopHub, unpairWorker } from '../pairing.js'
import { hasDesktopProfile, isDesktopRuntime } from '../runtime-kind.js'
import { fail, safeError } from '../util.js'
import { readWorkerConfig, startWorkerRuntime } from '../worker-runtime.js'

async function makeAdapter(runtime, config) {
  if (runtime === 'codex') {
    const { CodexAdapter } = await import('../adapters/desktop/codex.js')
    return new CodexAdapter({ cwd: config.cwd, bin: process.env.AGENT_HUB_CODEX_BIN || undefined })
  }
  const { AntigravityAdapter } = await import('../adapters/desktop/antigravity.js')
  return new AntigravityAdapter({ cwd: config.cwd, bin: process.env.AGENT_HUB_ANTIGRAVITY_BIN || undefined })
}

// The desktop management server owns this coordinator and a single Worker per profile.
export class DesktopManager {
  constructor({ runtime, home = desktopWorkerHome(runtime), adapterFactory = config => makeAdapter(runtime, config) }) {
    if (!isDesktopRuntime(runtime)) throw fail('unsupported-worker-profile')
    this.runtime = runtime
    this.home = resolve(home)
    this.configPath = join(this.home, 'config.json')
    this.adapterFactory = adapterFactory
    this.queue = Promise.resolve()
  }
  serialize(operation) {
    const current = this.queue.then(() => {
      if (this.closed) throw fail('desktop-manager-stopped')
      return operation()
    })
    this.queue = current.catch(() => {})
    return current
  }
  async activate() {
    if (this.current && !this.current.worker.stopped && !this.current.worker.unpaired) return
    if (this.current) { await this.current.close(); this.current = null }
    this.error = null
    if (!existsSync(this.configPath)) return
    let current
    try {
      current = await startWorkerRuntime({
        home: this.home, kind: 'desktop', runtime: this.runtime, adapterFactory: this.adapterFactory,
        onUnpaired: () => { if (this.current === current) this.current = null },
      })
      this.current = current
    } catch (error) {
      this.error = safeError(error)
      throw error
    }
  }
  start() {
    // The management panel remains reachable even when a saved worker cannot start.
    return this.serialize(() => this.activate().catch(() => {}))
  }
  async status() {
    const active = this.current?.worker
    const worker = active && !active.stopped && !active.unpaired ? active.status() : null
    let config = null
    try {
      const saved = JSON.parse(readFileSync(this.configPath, 'utf8'))
      if (hasDesktopProfile(saved, this.runtime)) config = {
        device_id: saved.device_id, hub: saved.hub, name: saved.name, cwd: saved.cwd,
        initial_session_id: saved.initial_session_id,
      }
    } catch {}
    const phase = this.error ? 'error' : worker?.endpoints.some(endpoint => endpoint.ready) && worker.connected ? 'running' : config ? 'waiting' : 'unpaired'
    const session_id = worker?.endpoints.find(endpoint => endpoint.runtime === this.runtime)?.session_id
    const binding = active?.adapters?.[this.runtime]?.binding
    const session = session_id && binding?.id === session_id ? { title: binding.title, cwd: binding.directory } : null
    return { runtime: this.runtime, paired: !!config, phase, error: this.error || null, config, worker, session }
  }
  preflight(input) {
    const config = this.current?.config
    const trust = config && input.ca_pem === undefined && input.hub === config.hub ? { ca_file: config.ca_file } : {}
    return preflightDesktopHub(this.runtime, { ...input, ...trust })
  }
  async probe(operation) {
    if (this.runtime !== 'codex') throw fail('unsupported-worker-profile')
    const adapter = await this.adapterFactory({ cwd: process.cwd() })
    try { return await operation(adapter) } finally { await adapter.close?.() }
  }
  sessions() {
    return this.serialize(() => this.probe(adapter => adapter.listSessions()))
  }
  pair({ hub, code, name, cwd, ca_pem, session_id }) {
    return this.serialize(async () => {
      if (existsSync(this.configPath)) throw fail('already-paired-use-replace-explicitly')
      if (session_id !== undefined) {
        if (this.runtime !== 'codex') throw fail('unsupported-worker-profile')
        if (session_id !== null) {
          const selected = await this.probe(adapter => adapter.inspectSession(session_id, cwd))
          cwd = selected.cwd
        } else if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw fail('workspace-directory-required')
      }
      const result = await pairDesktopWorker(this.home, this.runtime, { hub, code, name, cwd, ca_pem, session_id })
      await this.activate()
      if (session_id !== undefined) await this.current.worker.bindSession(this.runtime, session_id)
      return result
    })
  }
  check() {
    return this.serialize(async () => {
      await this.activate()
      if (!this.current) throw fail('desktop-worker-not-paired')
      return this.current.worker.checkCommunication()
    })
  }
  bind({ session_id }) {
    return this.serialize(async () => {
      await this.activate()
      if (!this.current) throw fail('desktop-worker-not-paired')
      return this.current.worker.bindSession(this.runtime, session_id)
    })
  }
  prepareRestart() {
    return this.serialize(() => this.current?.worker.prepareDesktopRestart())
  }
  unpair() {
    return this.serialize(async () => {
      if (existsSync(this.configPath)) readWorkerConfig(this.home, this.runtime, { validateWorkspace: false })
      if (!this.current) {
        const result = await unpairWorker(this.home)
        this.error = null
        return result
      }
      const current = this.current
      const result = await current.worker.unpair()
      await current.close()
      this.current = null
      this.error = null
      return result
    })
  }
  close() {
    return this.closing ??= (async () => {
      this.closed = true
      await this.queue
      await this.current?.close()
      this.current = null
    })()
  }
}
