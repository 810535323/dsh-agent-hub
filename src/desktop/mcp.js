import { createInterface } from 'node:readline'
import { safeError } from '../util.js'
import { desktopApp, publicDesktopStatus } from './ui.js'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const APP_EXTENSION = 'io.modelcontextprotocol/ui'
const APP_URI = 'ui://agent-hub/desktop-management.html'
const APP_MIME = 'text/html;profile=mcp-app'
const EMPTY_INPUT = { type: 'object', properties: {}, additionalProperties: false }
const appResource = { uri: APP_URI, name: 'Agent Hub', mimeType: APP_MIME }

const toolResult = (text, more = {}) => ({ content: [{ type: 'text', text }], ...more })
const errorResult = (text, id, code) => ({ jsonrpc: '2.0', id, error: { code, message: text } })

export async function runDesktopMcp({ runtime, getStatus, openManagement, input = process.stdin, output = process.stdout }) {
  let initialized = false
  let ui = false
  const browserCommand = `agent-hub-companion open ${runtime}`
  const send = message => output.write(JSON.stringify(message) + '\n')

  function tools() {
    const status = {
      name: 'agent_hub_status', title: 'Agent Hub',
      description: 'Show the local worker’s pairing, connection, fixed-session readiness, and active task count.',
      inputSchema: EMPTY_INPUT, annotations: { readOnlyHint: true, openWorldHint: false },
    }
    if (!ui) return [status]
    status._meta = { ui: { resourceUri: APP_URI } }
    if (runtime === 'antigravity') {
      status._meta['com.google.antigravity/ui'] = { entrypoints: [{ type: 'global', title: 'Agent Hub' }] }
    }
    return [status, {
      name: 'agent_hub_open_management', title: 'Open Agent Hub management',
      description: 'Open the local Agent Hub management page in the operator’s browser.',
      inputSchema: EMPTY_INPUT, annotations: { destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ['app'] } },
    }]
  }

  async function call(name) {
    try {
      if (name === 'agent_hub_open_management') {
        await openManagement()
        return toolResult('Opened Agent Hub management in the local browser.')
      }
      const status = publicDesktopStatus(await getStatus(), runtime)
      const connection = status.connected ? 'connected' : status.paired ? 'offline' : 'unpaired'
      const binding = status.ready ? 'Ready' : status.bound ? 'Unavailable' : 'Unbound'
      return toolResult(`Agent Hub (${runtime}) is ${connection}. Fixed session: ${binding}. Active tasks: ${status.active_tasks}. Open local management with ${browserCommand}.`, { structuredContent: status })
    } catch (error) {
      return toolResult(`Agent Hub: ${safeError(error)}. Open local management with ${browserCommand}.`, { isError: true })
    }
  }

  const client = createInterface({ input, crlfDelay: Infinity })
  for await (const line of client) {
    if (!line.trim()) continue
    let message
    try { message = JSON.parse(line) } catch { send(errorResult('Parse error', null, -32700)); continue }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      send(errorResult('Invalid request', null, -32600))
      continue
    }
    if (!Object.hasOwn(message, 'id')) continue
    const { id, method, params } = message
    const reply = result => send({ jsonrpc: '2.0', id, result })
    const reject = (text, code) => send(errorResult(text, id, code))
    try {
      if (method === 'ping') reply({})
      else if (method === 'initialize' && !initialized) {
        if (typeof params?.protocolVersion !== 'string') { reject('Invalid initialize parameters', -32602); continue }
        initialized = true
        ui = !!params.capabilities?.extensions?.[APP_EXTENSION]
        reply({
          protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'agent-hub-desktop', title: 'Agent Hub', version: '1.0.0' },
          instructions: `Agent Hub management runs locally. The operator can open the browser page with ${browserCommand}.`,
        })
      } else if (!initialized) reject('Initialize the session first', -32002)
      else if (method === 'tools/list') reply({ tools: tools() })
      else if (method === 'resources/list') reply({ resources: ui ? [appResource] : [] })
      else if (method === 'resources/templates/list') reply({ resourceTemplates: [] })
      else if (method === 'resources/read') {
        if (!ui || params?.uri !== APP_URI) reject('Resource unavailable', -32002)
        else reply({ contents: [{ uri: APP_URI, mimeType: APP_MIME, text: desktopApp(), _meta: { ui: { csp: {} } } }] })
      } else if (method === 'tools/call') {
        if (!tools().some(tool => tool.name === params?.name)) { reject('Unknown tool', -32602); continue }
        const args = params.arguments === undefined ? {} : params.arguments
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) { reject('This tool takes no arguments', -32602); continue }
        reply(await call(params.name))
      } else reject('Method not found', -32601)
    } catch { reject('Internal error', -32603) }
  }
}
