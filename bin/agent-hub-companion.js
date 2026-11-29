#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runDesktopMcp } from '../src/desktop/mcp.js'
import { publicDesktopStatus } from '../src/desktop/ui.js'
import { connectDesktopOwner, desktopOwnerScope, openDesktopPage, refreshDesktopOwner, serveDesktopOwner } from '../src/desktop/ui-owner.js'
import { isDesktopRuntime } from '../src/runtime-kind.js'
import { safeError } from '../src/util.js'

const entryPoint = fileURLToPath(import.meta.url)
const usage = 'Usage: agent-hub-companion {serve|start|refresh|mcp|open|status} {codex|antigravity} [--home <path>]'

export async function run(args) {
  const [mode, runtime, homeFlag, home] = args
  if (!['serve', 'start', 'refresh', 'daemon', 'mcp', 'open', 'status'].includes(mode) || !isDesktopRuntime(runtime) ||
    !(args.length === 2 || (args.length === 4 && homeFlag === '--home' && home))) {
    console.error(usage)
    process.exitCode = 1
    return
  }
  try {
    const scope = desktopOwnerScope(runtime, home)
    if (mode === 'serve' || mode === 'daemon') return await serveDesktopOwner(scope, { standby: mode === 'serve' })
    const connect = connectDesktopOwner(scope, entryPoint)
    const getStatus = async () => (await connect()).status
    const openManagement = async () => openDesktopPage((await connect()).url)
    if (mode === 'start') { await connect(); return }
    if (mode === 'refresh') { console.log(JSON.stringify(await refreshDesktopOwner(scope, connect))); return }
    if (mode === 'open') return await openManagement()
    if (mode === 'status') { console.log(JSON.stringify(publicDesktopStatus(await getStatus(), runtime))); return }
    void connect().catch(() => {})
    await runDesktopMcp({ runtime, getStatus, openManagement })
  } catch (error) {
    console.error(`Agent Hub: ${safeError(error)}`)
    process.exitCode = 1
  }
}

const invoked = process.argv[1]
if (invoked && existsSync(invoked) && realpathSync.native(invoked) === realpathSync.native(entryPoint)) {
  await run(process.argv.slice(2))
}
