import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { desktopWorkerHome } from '../installation.js'
import { digest, fail, safeError, secret, writeConfig } from '../util.js'
import { buildInfo } from '../build-info.js'
import { DesktopManager } from './manager.js'
import { startDesktopUi } from './ui.js'

const READY_TIMEOUT = 8000

function launchIdentity(runtime) {
  const native = runtime === 'codex'
    ? [process.env.AGENT_HUB_CODEX_BIN || 'codex', resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))]
    : [process.env.AGENT_HUB_ANTIGRAVITY_BIN || 'agy']
  return digest([process.execPath, process.versions.node, ...native].join('\0'))
}

export function desktopOwnerScope(runtime, dir = desktopWorkerHome(runtime)) {
  mkdirSync(resolve(dir), { recursive: true, mode: 0o700 })
  const home = realpathSync.native(dir)
  const canonical = process.platform === 'win32' ? home.toLowerCase() : home
  // A home owns one ledger even if two different runtime flags target it.
  const port = 19000 + Number.parseInt(digest(canonical).slice(0, 8), 16) % 13000
  const identity = digest(`${runtime}\0${canonical}`)
  const origin = `http://127.0.0.1:${port}`
  return { runtime, home, identity, port, origin, discovery: join(home, `companion-${runtime}.json`) }
}

function readOwner(scope) {
  try {
    const owner = JSON.parse(readFileSync(scope.discovery, 'utf8'))
    if (owner.identity === scope.identity && typeof owner.token === 'string' && /^[0-9a-f]{64}$/.test(owner.token)) return owner
  } catch {}
  return null
}

function requestOwner(scope, token, action, timeout = 1000) {
  return new Promise(resolve => {
    const req = request(scope.origin + '/api/' + action, {
      agent: false, method: 'POST',
      headers: { Origin: scope.origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': 2 },
    }, async response => {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          if (size > 32768) return resolve(null)
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve({ code: response.statusCode, body })
      } catch { resolve(null) }
      finally { req.destroy() }
    })
    const timer = setTimeout(() => req.destroy(), timeout)
    req.once('error', () => resolve(null))
    req.once('close', () => { clearTimeout(timer); resolve(null) })
    req.end('{}')
  })
}

async function findOwner(scope) {
  const owner = readOwner(scope)
  if (!owner) return null
  const response = await requestOwner(scope, owner.token, 'status')
  if (response?.code !== 200 || response.body?.runtime !== scope.runtime) return null
  return { status: response.body, token: owner.token, launch_identity: owner.launch_identity, url: `${scope.origin}/#${owner.token}` }
}

async function holdOwner(scope, controller) {
  const { signal } = controller
  const token = secret()
  const manager = new DesktopManager({ runtime: scope.runtime, home: scope.home })
  const ui = await startDesktopUi({ manager, port: scope.port, token, onRestart: () => controller.abort() })
  try {
    await manager.start()
    if (signal.aborted) return
    writeConfig(scope.discovery, { identity: scope.identity, launch_identity: launchIdentity(scope.runtime), token, pid: process.pid })
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } finally {
    ui.stopAccepting()
    try { await manager.close() }
    finally {
      try {
        if (readOwner(scope)?.token === token) unlinkSync(scope.discovery)
      } finally { await ui.close() }
    }
  }
}

export async function serveDesktopOwner(scope, { standby }) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let expiry = Date.now() + READY_TIMEOUT
  try {
    while (!controller.signal.aborted) {
      try { return await holdOwner(scope, controller) }
      catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        if (!standby) return
        if (await findOwner(scope)) expiry = Date.now() + READY_TIMEOUT
        else if (Date.now() > expiry) throw fail('companion-port-unavailable')
        await delay(750, undefined, { signal: controller.signal }).catch(error => {
          if (error.name !== 'AbortError') throw error
        })
      }
    }
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

export async function refreshDesktopOwner(scope, connect) {
  const installed_build = buildInfo().build
  const expectedContext = launchIdentity(scope.runtime)
  const initial = await findOwner(scope)
  const active = owner => owner?.status.build === installed_build && owner.launch_identity === expectedContext
  const result = (owner, reason) => ({
    activation: active(owner) ? 'active' : 'restart-required',
    build: owner?.status.build || null,
    installed_build,
    ...(reason ? { reason } : {}),
  })
  if (!initial) return result(await connect())
  if (active(initial)) return result(initial)
  const restart = await requestOwner(scope, initial.token, 'restart', 8000)
  if (restart?.code !== 200 || restart.body?.restarting !== true) {
    return result(initial, restart?.code === 404 ? 'older-companion-needs-restart' : restart?.body?.error ? safeError({ code: restart.body.error }) : 'companion-restart-unconfirmed')
  }
  const deadline = Date.now() + READY_TIMEOUT
  do {
    await delay(120)
    const owner = await findOwner(scope)
    if (owner?.token !== initial.token) return result(owner || await connect())
  } while (Date.now() < deadline)
  return result(initial, 'companion-restart-unconfirmed')
}

export function connectDesktopOwner(scope, entryPoint) {
  let starting
  return async () => {
    const existing = await findOwner(scope)
    if (existing) return existing
    starting ??= (async () => {
      const child = spawn(process.execPath, [entryPoint, 'daemon', scope.runtime, '--home', scope.home], {
        detached: true, stdio: 'ignore', windowsHide: true,
      })
      child.on('error', () => {})
      child.unref()
      const expiry = Date.now() + READY_TIMEOUT
      do {
        const owner = await findOwner(scope)
        if (owner) return owner
        await delay(120)
      } while (Date.now() < expiry)
      throw fail('companion-not-ready')
    })().finally(() => { starting = null })
    return starting
  }
}

export async function openDesktopPage(url) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]]
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', () => reject(fail('cannot-open-browser')))
    child.once('spawn', () => { child.unref(); resolve() })
  })
}
