(() => {
  const get = id => document.getElementById(id)
  const incomingToken = location.hash.slice(1)
  if (incomingToken) {
    sessionStorage.setItem('agent-hub-access', incomingToken)
    history.replaceState(null, '', location.pathname)
  }
  const token = sessionStorage.getItem('agent-hub-access')
  const connection = get('connection')
  const feedback = get('feedback')
  let status
  let busy = false

  function message(text, error = false) {
    feedback.textContent = text || ''
    feedback.hidden = !text
    feedback.dataset.error = error
  }

  async function api(method, body = {}) {
    const response = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    if (response.status === 401) throw new Error('本机访问已失效。请从插件或终端重新打开管理页。')
    if (!response.ok) throw new Error(result.error)
    return result
  }

  function updateControls() {
    for (const element of document.querySelectorAll('button')) element.disabled = busy
    if (status) {
      get('check').disabled ||= !status.connected
      get('create').disabled ||= status.active_tasks > 0
      get('unpair').disabled ||= status.active_tasks > 0
      get('bind-form').querySelector('[type=submit]').disabled ||= status.active_tasks > 0
    }
  }

  function render(value) {
    status = value
    const runtime = value.runtime === 'antigravity' ? 'Antigravity' : 'Codex'
    connection.textContent = `${runtime} · ${value.connected ? '在线' : value.paired ? '离线' : '未配对'}`
    connection.dataset.connected = value.connected
    get('configuration').hidden = value.paired
    get('device').hidden = !value.paired
    get('binding').hidden = !value.paired
    get('hub').textContent = value.hub || '—'
    get('device-id').textContent = [value.name, value.device_id].filter(Boolean).join(' · ') || '—'
    get('directory').textContent = value.cwd || '—'
    get('tasks').textContent = value.active_tasks
    get('session-id').textContent = value.session_id || '—'
    get('session-state').textContent = value.ready ? '可用' : value.bound ? '不可用' : '尚未绑定'
    updateControls()
  }

  async function action(method, body, success) {
    if (busy) return
    busy = true
    updateControls()
    message('正在处理…')
    try {
      const result = await api(method, body)
      if (method !== 'check') render(result)
      message(typeof success === 'function' ? success(result) : success)
      if (method === 'pair') get('pair-form').reset()
      if (method === 'bind') get('bind-form').reset()
    } catch (error) {
      message(error.message, true)
    } finally {
      busy = false
      updateControls()
    }
  }

  let reading = false
  async function refresh() {
    if (busy || reading || document.hidden) return
    reading = true
    try {
      const fresh = await api('status')
      if (busy) return
      if (fresh.error && (!status || fresh.error !== status.error)) message(fresh.error, true)
      render(fresh)
    } catch (error) {
      connection.textContent = '本机服务不可用'
      message(error.message, true)
    } finally { reading = false }
  }

  get('pair-form').addEventListener('submit', event => {
    event.preventDefault()
    const payload = Object.fromEntries(new FormData(event.currentTarget))
    for (const key of ['hub', 'code', 'cwd', 'name']) payload[key] = payload[key].trim()
    for (const optional of ['name', 'ca_pem']) if (!payload[optional].trim()) delete payload[optional]
    void action('pair', payload, '设备已配对。请绑定固定会话。')
  })
  get('bind-form').addEventListener('submit', event => {
    event.preventDefault()
    const session_id = new FormData(event.currentTarget).get('session_id').trim()
    void action('bind', { session_id }, '已绑定会话。')
  })
  get('create').addEventListener('click', () => {
    if (window.confirm('新建会话并设为此设备的固定会话？')) void action('bind', { session_id: null }, '已新建并绑定会话。')
  })
  get('check').addEventListener('click', () => void action('check', {}, result => `主控已响应。往返用时 ${result.latency_ms} ms。`))
  get('unpair').addEventListener('click', () => {
    if (window.confirm('解除此设备与主控的配对？')) void action('unpair', {}, '设备已解除配对。')
  })

  if (!token) {
    connection.textContent = '需要本机授权'
    message('请从 Agent Hub 插件或终端命令打开本机管理页。', true)
    return
  }
  void refresh()
  setInterval(refresh, 4000)
})()
