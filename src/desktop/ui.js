import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fail, requireText, safeError, sameSecret, secret } from '../util.js'
import { buildInfo } from '../build-info.js'

const MAX_BODY = 128 * 1024
const asset = name => readFileSync(new URL(`./assets/${name}`, import.meta.url), 'utf8')

export function desktopPage() {
  return asset('management.html').replace('/* styles */', () => asset('management.css'))
    .replace('/* script */', () => asset('management.js'))
}

export function desktopApp() {
  return asset('app.html').replace('/* styles */', () => asset('management.css'))
    .replace('/* script */', () => asset('app.js'))
}

export function publicDesktopStatus(status, runtime) {
  return {
    runtime,
    paired: status?.paired === true,
    connected: status?.connected === true,
    bound: status?.bound === true,
    ready: status?.ready === true,
    active_tasks: Number.isSafeInteger(status?.active_tasks) && status.active_tasks > 0 ? status.active_tasks : 0,
  }
}

function localStatus(status) {
  const worker = status?.worker
  const runtime = status?.runtime
  const endpoint = worker?.endpoints?.find(item => item.runtime === runtime)
  const error = status?.error || worker?.connection_error || endpoint?.unavailable_reason
  const initial = status?.config?.initial_session_id
  return {
    runtime,
    installed: true,
    build: buildInfo().build,
    paired: status?.paired === true,
    connected: worker?.connected === true,
    bound: typeof endpoint?.session_id === 'string' && !!endpoint.session_id,
    ready: endpoint?.ready === true,
    active_tasks: worker?.active_tasks?.length || 0,
    phase: safeError({ code: status?.phase }),
    error: error ? safeError({ code: error }) : null,
    hub: status?.config?.hub || worker?.hub || null,
    device_id: status?.config?.device_id || worker?.device_id || null,
    name: status?.config?.name || null,
    cwd: status?.config?.cwd || null,
    session_id: endpoint?.session_id || null,
    session_title: status?.session?.title || null,
    session_cwd: status?.session?.cwd || status?.config?.cwd || null,
    pending_binding: !endpoint?.session_id && (initial === null || typeof initial === 'string') ? { session_id: initial } : null,
    last_contact_at: worker?.last_contact_at || null,
  }
}

async function readBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY) throw fail('body-too-large')
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw fail('invalid-json') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('invalid-json-object')
  return body
}

function exactFields(body, allowed) {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw fail('invalid-request-fields')
}

function hubFields(body) {
  const payload = { hub: requireText(body.hub, 'hub', 4096) }
  if (body.ca_pem !== undefined) payload.ca_pem = requireText(body.ca_pem, 'certificate', 32000)
  return payload
}

export async function startDesktopUi({ manager, port = 0, token = secret(), onRestart }) {
  const page = desktopPage()
  let closing = false
  const routes = new Map([
    ['/api/status', async body => { exactFields(body, []); return localStatus(await manager.status()) }],
    ['/api/preflight', async body => {
      exactFields(body, ['hub', 'ca_pem'])
      return manager.preflight(hubFields(body))
    }],
    ['/api/sessions', async body => {
      exactFields(body, [])
      return manager.sessions()
    }],
    ['/api/pair', async body => {
      exactFields(body, ['hub', 'code', 'name', 'cwd', 'ca_pem', 'session_id'])
      const payload = {
        ...hubFields(body), code: requireText(body.code, 'pair-code', 128),
      }
      if (body.session_id !== undefined) payload.session_id = body.session_id === null ? null : requireText(body.session_id, 'session-id', 256)
      if (body.cwd !== undefined || !payload.session_id) payload.cwd = requireText(body.cwd, 'cwd', 4096)
      if (body.name !== undefined) payload.name = requireText(body.name, 'name', 256)
      await manager.pair(payload)
      return localStatus(await manager.status())
    }],
    ['/api/check', async body => {
      exactFields(body, [])
      const result = await manager.check()
      return { connected: result.connected === true, latency_ms: result.latency_ms, checked_at: result.checked_at }
    }],
    ['/api/bind', async body => {
      exactFields(body, ['session_id'])
      const session_id = body.session_id === null ? null : requireText(body.session_id, 'session-id', 256)
      await manager.bind({ session_id })
      return localStatus(await manager.status())
    }],
    ['/api/unpair', async body => {
      exactFields(body, [])
      await manager.unpair()
      return localStatus(await manager.status())
    }],
  ])
  if (typeof onRestart === 'function') routes.set('/api/restart', async (body, response) => {
    exactFields(body, [])
    await manager.prepareRestart()
    const restart = () => {
      response.off('finish', restart)
      response.off('close', restart)
      setImmediate(onRestart)
    }
    if (response.destroyed) restart()
    else {
      response.once('finish', restart)
      response.once('close', restart)
    }
    return { restarting: true }
  })
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, async (request, response) => {
    const host = `127.0.0.1:${server.address().port}`
    const origin = `http://${host}`
    const reply = (status, value, type = 'application/json; charset=utf-8') => {
      response.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      })
      response.end(type.startsWith('application/json') ? JSON.stringify(value) : value)
    }
    try {
      if (request.headers.host !== host || (request.headers.origin !== undefined && request.headers.origin !== origin)) return reply(403, { error: 'invalid-origin' })
      if (closing) return reply(503, { error: 'companion-stopping' })
      if (request.url === '/' && request.method === 'GET') return reply(200, page, 'text/html; charset=utf-8')
      const route = routes.get(request.url)
      if (!route) return reply(404, { error: 'not-found' })
      if (request.method !== 'POST') return reply(405, { error: 'method-not-allowed' })
      if (request.headers.origin !== origin || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) return reply(403, { error: 'invalid-origin' })
      if (!sameSecret(request.headers.authorization, `Bearer ${token}`)) return reply(401, { error: 'invalid-local-access' })
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) return reply(415, { error: 'json-required' })
      const body = await readBody(request)
      return reply(200, await route(body, response))
    } catch (error) {
      const code = safeError(error)
      const status = code === 'body-too-large' ? 413 : code.startsWith('invalid-') ? 400 : 409
      const hub_info = request.url === '/api/preflight' ? error?.hub_info : undefined
      if (!response.destroyed) reply(status, { error: code, hub_info })
    }
  })
  server.listen({ host: '127.0.0.1', port, exclusive: true })
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin, url: `${origin}/#${token}`,
    stopAccepting() { closing = true },
    close: () => new Promise((resolve, reject) => {
      closing = true
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}
