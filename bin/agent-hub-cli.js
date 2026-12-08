#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CodexAdapter } from '../src/adapters/desktop/codex.js'
import { AntigravityAdapter } from '../src/adapters/desktop/antigravity.js'
import { extractKeywords, searchSessionCatalog } from '../src/session-search.js'
import { Store } from '../src/store.js'
import { safeError } from '../src/util.js'

const USAGE = `Usage:
  agent-hub-cli sessions list --runtime <codex|antigravity> [--cwd <dir>] [--limit <n>]
  agent-hub-cli sessions search --runtime <codex|antigravity> --query <text> [--cwd <dir>] [--limit <n>]
  agent-hub-cli run --runtime <codex|antigravity> --session-id <id> --prompt <text> [--cwd <dir>] [--output <file>]
  agent-hub-cli exec --runtime <codex|antigravity> --prompt <text> [--mode <read-only|write>] [--cwd <dir>] [--model <name>] [--output <file>]`

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

function findCodexBin(explicit) {
  if (explicit && existsSync(explicit)) return explicit
  if (process.env.AGENT_HUB_CODEX_BIN && existsSync(process.env.AGENT_HUB_CODEX_BIN)) return process.env.AGENT_HUB_CODEX_BIN
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
    if (localApp && existsSync(localApp)) return localApp
    try {
      const installLocation = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation",
      ], { encoding: 'utf8', windowsHide: true, timeout: 4000 }).trim()
      if (installLocation) {
        const candidate = join(installLocation, 'app', 'resources', 'codex.exe')
        if (existsSync(candidate)) return candidate
      }
    } catch {}
    const appsDir = 'C:\\Program Files\\WindowsApps'
    try {
      const pkgs = readdirSync(appsDir).filter((name) => name.startsWith('OpenAI.Codex_')).sort().reverse()
      for (const pkg of pkgs) {
        const candidate = join(appsDir, pkg, 'app', 'resources', 'codex.exe')
        if (existsSync(candidate)) return candidate
      }
    } catch {}
  }
  return 'codex'
}

function findAgyBin(explicit) {
  if (explicit && existsSync(explicit)) return explicit
  if (process.env.AGENT_HUB_ANTIGRAVITY_BIN) return process.env.AGENT_HUB_ANTIGRAVITY_BIN
  return 'agy'
}

function createAdapter(runtime, cwd, bin) {
  if (runtime === 'codex') {
    return new CodexAdapter({ cwd, bin: findCodexBin(bin), timeoutMs: 30000 })
  }
  if (runtime === 'antigravity') {
    return new AntigravityAdapter({ cwd, bin: findAgyBin(bin), requestTimeout: 30000 })
  }
  throw Object.assign(new Error('unsupported-runtime'), { code: 'unsupported-runtime' })
}

function touchCodexGuiIdleTimer(runtime) {
  if (runtime !== 'codex') return
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const statePath = join(dshHome, 'agent-hub', 'codex-gui-state.json')
  if (!existsSync(statePath)) return
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (state?.closed_by_hub === true) {
      state.last_task_finished_at = new Date().toISOString()
      writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
    }
  } catch {}
}

function writeOut(value, outputPath) {
  const json = JSON.stringify(value, null, 2)
  if (outputPath) {
    mkdirSync(dirname(resolve(outputPath)), { recursive: true })
    writeFileSync(resolve(outputPath), typeof value?.answer === 'string' ? value.answer : json, 'utf8')
  }
  process.stdout.write(json + '\n')
}

async function runHeadlessExec({ runtime, prompt, mode = 'read-only', cwd, model, bin, outputPath }) {
  const workdir = resolve(cwd || process.cwd())
  if (runtime === 'codex') {
    const tempDir = mkdtempSync(join(tmpdir(), 'agent-hub-exec-'))
    const outFile = join(tempDir, 'last-message.txt')
    const sandbox = mode === 'write' ? 'workspace-write' : 'read-only'
    const args = ['exec', '-s', sandbox]
    if (mode !== 'write') args.push('--ignore-rules')
    if (model) args.push('-m', model)
    args.push('-o', outFile, prompt)
    try {
      const { code, stdout, stderr } = await spawnOnce(findCodexBin(bin), args, workdir)
      const answer = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : stdout.trim()
      const result = { ok: code === 0, runtime, mode, cwd: workdir, exit_code: code, answer, ...(code !== 0 && stderr.trim() ? { error: stderr.trim().slice(0, 1000) } : {}) }
      touchCodexGuiIdleTimer(runtime)
      writeOut(result, outputPath)
      if (code !== 0) process.exitCode = 1
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
    return
  }
  if (runtime === 'antigravity') {
    // Per headless CLI convention, -p must come last directly before the prompt, with stdin closed.
    const args = []
    if (mode !== 'write') args.push('--mode', 'plan')
    if (model) args.push('--model', model)
    args.push('-p', prompt)
    const { code, stdout, stderr } = await spawnOnce(findAgyBin(bin), args, workdir)
    const result = { ok: code === 0, runtime, mode, cwd: workdir, exit_code: code, answer: stdout.trim(), ...(code !== 0 && stderr.trim() ? { error: stderr.trim().slice(0, 1000) } : {}) }
    writeOut(result, outputPath)
    if (code !== 0) process.exitCode = 1
    return
  }
  throw Object.assign(new Error('unsupported-runtime'), { code: 'unsupported-runtime' })
}

function spawnOnce(bin, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const err = []
    child.stdout.on('data', (c) => out.push(c))
    child.stderr.on('data', (c) => err.push(c))
    child.once('error', reject)
    child.once('close', (code) => resolvePromise({
      code: code ?? 1,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }))
  })
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const [cmd, sub] = positionals
  if (!cmd || flags.help) {
    process.stdout.write(USAGE + '\n')
    return
  }
  const runtime = String(flags.runtime || 'codex')
  const cwd = resolve(String(flags.cwd || process.cwd()))

  if (cmd === 'exec') {
    const prompt = String(flags.prompt || '')
    if (!prompt.trim()) throw Object.assign(new Error('prompt-required'), { code: 'prompt-required' })
    await runHeadlessExec({
      runtime, prompt, mode: flags.mode === 'write' ? 'write' : 'read-only',
      cwd, model: typeof flags.model === 'string' ? flags.model : undefined,
      bin: typeof flags.bin === 'string' ? flags.bin : undefined,
      outputPath: typeof flags.output === 'string' ? flags.output : undefined,
    })
    return
  }

  const store = new Store(':memory:')
  const adapter = createAdapter(runtime, cwd, typeof flags.bin === 'string' ? flags.bin : undefined)
  adapter.setStore?.(store)
  try {
    if (cmd === 'sessions' && (sub === 'list' || sub === 'search')) {
      const listed = await adapter.listSessions(cwd)
      const catalog = (listed.sessions || []).map((s) => ({
        device_id: 'local', device_name: 'local', endpoint_id: `local:${runtime}`, runtime,
        ...s, keywords: extractKeywords((s.title || '') + ' ' + (s.cwd || ''), 16),
        last_summary: '', last_active_at: s.last_active_at || null, status: s.status || 'idle', online: true, is_default_binding: false,
      }))
      const limit = Number(flags.limit) || 10
      const sessions = sub === 'search'
        ? searchSessionCatalog(catalog, { query: String(flags.query || ''), runtime, cwd: flags['filter-cwd'] ? String(flags['filter-cwd']) : undefined, limit })
        : searchSessionCatalog(catalog, { query: '', runtime, cwd: flags['filter-cwd'] ? String(flags['filter-cwd']) : undefined, limit })
      writeOut({ ok: true, runtime, total: catalog.length, truncated: listed.truncated === true, sessions })
      return
    }
    if (cmd === 'run') {
      const sessionId = String(flags['session-id'] || '')
      const prompt = String(flags.prompt || '')
      if (!sessionId) throw Object.assign(new Error('session-id-required'), { code: 'session-id-required' })
      if (!prompt.trim()) throw Object.assign(new Error('prompt-required'), { code: 'prompt-required' })
      const task = {
        id: 'cli-' + Date.now(),
        attempt_id: 'attempt-1',
        binding_version: 1,
        runtime,
        session_id: sessionId,
        target_session_id: sessionId,
        ...(flags.cwd ? { cwd } : {}),
        prompt,
      }
      const result = await adapter.run(task, { started() {} })
      touchCodexGuiIdleTimer(runtime)
      writeOut({ ok: result.status === 'completed', runtime, session_id: sessionId, ...result }, typeof flags.output === 'string' ? flags.output : undefined)
      if (result.status !== 'completed') process.exitCode = 1
      return
    }
    process.stderr.write(USAGE + '\n')
    process.exitCode = 1
  } finally {
    await adapter.close?.()
    store.close()
  }
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: safeError(error) }) + '\n')
  process.exitCode = 1
})
