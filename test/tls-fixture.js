import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { temp } from './helpers.js'

// Each test process owns its certificate. No private key is committed or packaged.
let fixture
function openssl(args) {
  const gitOpenSSL = join(process.env.ProgramFiles || 'C:/Program Files', 'Git/usr/bin/openssl.exe')
  const executable = process.env.AGENT_HUB_OPENSSL || (process.platform === 'win32' && existsSync(gitOpenSSL) ? gitOpenSSL : 'openssl')
  const result = spawnSync(executable, args, { encoding: 'utf8', windowsHide: true })
  if (result.error || result.status !== 0) throw new Error('TLS tests require OpenSSL 1.1.1+: set AGENT_HUB_OPENSSL to the executable path. ' + (result.error?.message || result.stderr))
}

export function testTLS({ fresh = false } = {}) {
  if (fixture && !fresh) return fixture
  const directory = temp()
  const certFile = join(directory, 'server-cert.pem'), keyFile = join(directory, 'server-key.pem')
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2', '-subj', '/CN=localhost', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'])
  const created = { certFile, keyFile }
  if (!fresh) fixture = created
  return created
}

export function testTLSLeaf(ca) {
  const directory = temp()
  const keyFile = join(directory, 'leaf-key.pem'), certFile = join(directory, 'leaf-cert.pem')
  const csr = join(directory, 'leaf.csr'), extensions = join(directory, 'extensions.txt')
  writeFileSync(extensions, 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n')
  openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', csr, '-subj', '/CN=test-listener'])
  openssl(['x509', '-req', '-in', csr, '-CA', ca.certFile, '-CAkey', ca.keyFile, '-set_serial', '42', '-days', '1', '-extfile', extensions, '-out', certFile])
  return { certFile, keyFile }
}
