(() => {
  const get = id => document.getElementById(id)
  const parent = window.parent
  const pending = new Map()
  let nextId = 0

  function send(message) { parent.postMessage({ jsonrpc: '2.0', ...message }, '*') }
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('连接超时'))
      }, 15000)
      pending.set(id, { resolve, reject, timer })
      send({ id, method, params })
    })
  }

  addEventListener('message', event => {
    const data = event.data
    if (event.source !== parent || data?.jsonrpc !== '2.0') return
    if (data.method === 'ping' || data.method === 'ui/resource-teardown') {
      send({ id: data.id, result: {} })
      return
    }
    const waiting = pending.get(data.id)
    if (!waiting || (!Object.hasOwn(data, 'result') && !data.error)) return
    pending.delete(data.id)
    clearTimeout(waiting.timer)
    if (data.error) waiting.reject(new Error(data.error.message))
    else waiting.resolve(data.result)
  })

  function feedback(text, error = false) {
    const element = get('feedback')
    element.textContent = text
    element.dataset.error = error
    element.hidden = !text
  }

  function render(status) {
    if (!status) return
    get('runtime').textContent = status.runtime === 'antigravity' ? 'Antigravity' : 'Codex'
    get('binding').textContent = status.ready ? '可用' : status.bound ? '已绑定 · 不可用' : '尚未绑定'
    get('tasks').textContent = status.active_tasks
    get('connection').textContent = status.connected ? '在线' : status.paired ? '离线' : '未配对'
    get('connection').dataset.connected = status.connected
  }

  async function call(name) {
    const result = await request('tools/call', { name, arguments: {} })
    if (result.isError) throw new Error(result.content?.[0]?.text || '本机服务不可用')
    return result
  }

  async function refresh() {
    feedback('')
    try { render((await call('agent_hub_status')).structuredContent) }
    catch (error) { feedback(error.message, true) }
  }

  get('refresh').addEventListener('click', refresh)
  get('open').addEventListener('click', async event => {
    const button = event.currentTarget
    button.disabled = true
    try {
      await call('agent_hub_open_management')
      feedback('已打开本机管理页。')
    } catch (error) { feedback(error.message, true) }
    finally { button.disabled = false }
  })

  request('ui/initialize', { appInfo: { name: 'agent-hub', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' })
    .then(() => {
      send({ method: 'ui/notifications/initialized' })
      get('refresh').disabled = false
      get('open').disabled = false
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => send({
          method: 'ui/notifications/size-changed', params: { height: Math.ceil(document.body.getBoundingClientRect().height) },
        })).observe(document.body)
      }
      void refresh()
    })
    .catch(error => feedback(error.message, true))
})()
