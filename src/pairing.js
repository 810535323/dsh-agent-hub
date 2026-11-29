import { existsSync, readFileSync, mkdirSync, writeFileSync, realpathSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { hostname } from 'node:os'
import { acquireWorker, workerOwner } from './worker-runtime.js'
import { Store } from './store.js'
import { TERMINAL, VERSION } from './protocol.js'
import { requestUnpair, finishUnpair } from './unpair.js'
import { hubUrl, clientTLS, getJson, postJson, hubConnectionError } from './transport.js'
import { fail, secret, writeConfig, requireText, sleep } from './util.js'
import { distribution } from './installation.js'
import { DESKTOP_PROFILE, isDesktopRuntime } from './runtime-kind.js'

export const packageRoot = resolve(import.meta.dirname, '..')
export function deploymentDefaults() {
  const path = join(packageRoot, 'deployment.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
}
export async function pairWorker(home, input) {
  if (input.runtimes && (input.runtimes.length !== 1 || input.runtimes[0] !== 'harness')) throw fail('unsupported-worker-profile')
  input = { ...input, runtimes: ['harness'] }
  const owner = workerOwner(home)
  if (owner) {
    if (input.replace !== true) throw fail('worker-already-running-or-owner-unverifiable')
    if (owner.kind !== 'plugin') throw fail('external-worker-must-be-stopped-before-repair')
    let operation
    try { operation = await workerControl(home, 'pair.replace', input) }
    catch (e) { if (e.code === 'unknown-control-method') throw fail('running-worker-needs-upgrade-for-replace'); throw e }
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const path = join(home, 'pair-replace-state.json')
      const status = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
      if (status?.operation_id === operation.operation_id) {
        if (status.state === 'completed') return status.result
        if (status.state === 'failed') throw fail(status.error || 'pair-replacement-failed')
      }
      await sleep(100)
    }
    throw fail('pair-replacement-pending-check-status')
  }
  const release = acquireWorker(home, 'pair')
  try { return await pairStoppedWorker(home, input) } finally { release() }
}
export async function pairDesktopWorker(home, runtime, input) {
  if (!isDesktopRuntime(runtime)) throw fail('unsupported-worker-profile')
  const release = acquireWorker(home, 'pair')
  try { return await pairStoppedWorker(home, { ...input, replace: false }, runtime) } finally { release() }
}

export async function preflightDesktopHub(runtime, input) {
  if (!isDesktopRuntime(runtime)) throw fail('unsupported-worker-profile')
  const hub = hubUrl(input.hub, input.allow_insecure === true)
  const ca = pairingCertificate(hub, input)
  return readDesktopHealth(runtime, hub, ca ? { ca } : {})
}

function pairingCertificate(hub, input) {
  const defaults = deploymentDefaults()
  const ca = input.ca_pem !== undefined ? Buffer.from(requireText(input.ca_pem, 'certificate', 32000))
    : input.ca_file ? clientTLS(input).ca
      : defaults.hub === hub && defaults.caFile ? readFileSync(join(packageRoot, defaults.caFile)) : null
  if (!ca) return ca
  const blocks = ca.toString('utf8').trim().split(/(?<=-----END CERTIFICATE-----)\s*/)
  try {
    for (const block of blocks) {
      const header = '-----BEGIN CERTIFICATE-----'
      const footer = '-----END CERTIFICATE-----'
      if (!block.startsWith(header) || !block.endsWith(footer) ||
          !/^[A-Za-z0-9+/=\s]+$/.test(block.slice(header.length, -footer.length))) throw fail('invalid-certificate')
      new X509Certificate(block)
    }
  } catch { throw fail('invalid-certificate') }
  return ca
}

async function readDesktopHealth(runtime, hub, tls) {
  let health
  try { health = await getJson(hub + '/health', tls) } catch (error) { throw hubConnectionError(error) }
  const body = health.body
  if (health.status !== 200 || body?.ok !== true) throw fail('hub-incompatible-response')
  const desktop_runtimes = Array.isArray(body.desktop_runtimes) ? body.desktop_runtimes.filter(isDesktopRuntime) : []
  const worker_types = Array.isArray(body.worker_types) ? body.worker_types.filter(type => type === 'harness' || isDesktopRuntime(type))
    : [...(body.runtime === 'harness' ? ['harness'] : []), ...desktop_runtimes]
  const label = value => typeof value === 'string' && /^[a-zA-Z0-9.:+_-]{1,128}$/.test(value) && value !== 'latest' ? value : null
  const hub_info = {
    hub, desktop_worker_profile: body.desktop_worker_profile === DESKTOP_PROFILE ? DESKTOP_PROFILE : null, desktop_runtimes, worker_types,
    protocol: Number.isSafeInteger(body.protocol) ? body.protocol : null, protocol_version: label(body.protocol_version),
    version: label(body.version), build: label(body.build), commit: label(body.commit),
  }
  if (!hub_info.desktop_worker_profile || !desktop_runtimes.includes(runtime) || !worker_types.includes(runtime)) {
    throw Object.assign(fail('hub-does-not-support-desktop-workers'), { hub_info })
  }
  if (hub_info.protocol !== VERSION) throw Object.assign(fail('hub-incompatible-protocol'), { hub_info })
  return hub_info
}

async function pairStoppedWorker(home, input, runtime = 'harness') {
  const path = join(home, 'config.json')
  if (existsSync(path) && input.replace !== true) throw fail('already-paired-use-replace-explicitly')
  const hub = hubUrl(input.hub, input.allow_insecure === true)
  requireText(input.code, 'pair-code', 128)
  let cwd
  try { cwd = realpathSync.native(resolve(input.cwd)); if (!statSync(cwd).isDirectory()) throw fail('workspace-directory-required') }
  catch { throw fail('workspace-directory-required') }
  const desktop = isDesktopRuntime(runtime)
  const runtimes = [runtime]
  if (!desktop && !distribution().runtimes.includes(runtime)) throw fail('runtime-not-supported-by-this-package')
  const port = input.local_port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail('invalid-local-port')
  const ca = pairingCertificate(hub, input)
  const tls = ca ? { ca } : {}
  const profile = desktop ? { worker_profile: DESKTOP_PROFILE, runtime } : {}
  if (desktop) await readDesktopHealth(runtime, hub, tls)
  let response
  try {
    response = await postJson(hub + '/v2/enroll', { code: input.code.trim(), name: input.name || hostname(), ...profile }, tls)
  } catch (error) {
    throw desktop ? hubConnectionError(error) : error
  }
  if (response.status !== 200 || response.body?.ok !== true) {
    const code = response.body?.error
    if (desktop && !['invalid-pair-code', 'unsupported-worker-profile', 'worker-profile-mismatch', 'invalid-device-name'].includes(code)) throw fail('pair-failed')
    throw fail(code || 'pair-failed')
  }
  if (desktop && (response.body.worker_profile !== DESKTOP_PROFILE || response.body.runtime !== runtime)) throw fail('worker-profile-mismatch')
  const { device_id, token } = response.body
  requireText(device_id, 'device-id', 256); requireText(token, 'device-token', 256)
  if (!/^dev_[a-zA-Z0-9-]+$/.test(device_id)) throw fail('invalid-device-id')
  const config = { hub, device_id, token, name: input.name || hostname(), local_token: secret(), cwd, runtimes, database: 'worker-' + device_id + '.sqlite', local_port: port, ...profile }
  if (runtime === 'codex' && input.session_id !== undefined) config.initial_session_id = input.session_id
  if (input.allow_insecure === true) config.allow_insecure = true
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (ca) { config.ca_file = join(home, 'hub-ca-' + device_id + '.pem'); writeFileSync(config.ca_file, ca, { mode: 0o600 }) }
  writeConfig(path, config)
  return { device_id, hub, name: config.name, cwd, runtimes }
}
export async function workerControl(home, method, payload = {}) {
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  const owner = workerOwner(home)
  if (owner?.device_id && owner.device_id !== config.device_id) throw fail('worker-owner-unverifiable')
  const port = owner?.control_port || config.local_port
  if (!port) throw fail('worker-not-running-or-starting')
  const result = await postJson('http://127.0.0.1:' + port + '/control', { method, payload }, { headers: { Authorization: 'Bearer ' + config.local_token } })
  if (!result.body.ok) throw fail(result.body.error || 'worker-control-failed')
  return result.body.value
}

export async function unpairWorker(home) {
  if (!existsSync(join(home, 'config.json'))) return { unpaired: true, already_unpaired: true }
  if (workerOwner(home)) return workerControl(home, 'unpair')
  const release = acquireWorker(home, 'unpair')
  try {
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
    const store = new Store(join(home, config.database || 'worker.sqlite'))
    try { if (store.all('tasks').some((t) => !TERMINAL.has(t.status))) throw fail('runtime-has-active-tasks') }
    finally { store.close() }
    return finishUnpair(home, config, await requestUnpair(config))
  } finally { release() }
}
