import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { fail } from './util.js'
import { MAX_FRAME } from './protocol.js'

export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

export function hubUrl(raw, allowInsecure = false) {
  let url
  try { url = new URL(raw) } catch { throw fail('invalid-hub-url') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw fail('invalid-hub-url')
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !allowInsecure) throw fail('https-required')
  return url.origin
}

export function clientTLS(config) {
  return config.ca_file ? { ca: readFileSync(config.ca_file) } : {}
}

// The same explicit trust anchor is used for enrollment and the long-lived WSS connection.
// Do not disable certificate or hostname verification for IP-address connections.
export function postJson(url, payload, tls = {}) {
  const data = Buffer.from(JSON.stringify(payload))
  return requestJson(url, {
    ...tls, method: 'POST', headers: { ...tls.headers, 'Content-Type': 'application/json', 'Content-Length': data.length },
  }, data)
}

export function getJson(url, tls = {}) { return requestJson(url, { ...tls, method: 'GET' }) }

export function hubConnectionError(error) {
  const code = error?.code || ''
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return fail('hub-certificate-hostname-mismatch')
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return fail('hub-certificate-date-invalid')
  if (/^(?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(?:GET_ISSUER_CERT(?:_LOCALLY)?|VERIFY_LEAF_SIGNATURE)|CERT_(?:UNTRUSTED|REJECTED|SIGNATURE_FAILURE|REVOKED)|INVALID_CA)$/.test(code)) return fail('hub-certificate-untrusted')
  if (/^(?:ERR_TLS_|ERR_SSL_|EPROTO)/.test(code)) return fail('hub-tls-handshake-failed')
  if (code === 'hub-request-timeout' || code === 'ETIMEDOUT') return fail('hub-request-timeout')
  if (code === 'invalid-hub-response' || code === 'body-too-large' || /^HPE_/.test(code)) return fail('hub-incompatible-response')
  return fail('hub-unreachable')
}

function requestJson(url, options, data) {
  return new Promise((resolve, reject) => {
    const transport = new URL(url).protocol === 'https:' ? https : http
    const request = transport.request(url, options, (response) => {
      const chunks = []; let size = 0
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_FRAME) response.destroy(fail('body-too-large'))
        else chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }) }
        catch { reject(fail('invalid-hub-response')) }
      })
    })
    const timer = setTimeout(() => request.destroy(fail('hub-request-timeout')), 10_000)
    request.once('close', () => clearTimeout(timer))
    request.on('error', reject)
    request.end(data)
  })
}
