import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { desktopWorkerHome } from '../installation.js'
import { pairDesktopWorker, unpairWorker } from '../pairing.js'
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
      }
    } catch {}
    const phase = this.error ? 'error' : worker?.endpoints.some(endpoint => endpoint.ready) && worker.connected ? 'running' : config ? 'waiting' : 'unpaired'
    return { runtime: this.runtime, paired: !!config, phase, error: this.error || null, config, worker }
  }
  pair({ hub, code, name, cwd, ca_pem }) {
    return this.serialize(async () => {
      const result = await pairDesktopWorker(this.home, this.runtime, { hub, code, name, cwd, ca_pem })
      await this.activate()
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
