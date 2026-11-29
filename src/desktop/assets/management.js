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
  const pairForm = get('pair-form')
  const field = name => pairForm.elements.namedItem(name)
  const sessionPicker = get('session-picker')
  const sessionMode = get('session-mode')
  let checkedHub
  let describedHub
  let sessions
  let status
  let busy = false
  let revision = 0
  const errors = {
    'invalid-hub-url': '请输入主控地址，例如 https://hub.example.com:9443。',
    'https-required': '远程主控地址必须使用 HTTPS。',
    'invalid-certificate': '请选择有效的 PEM 格式证书文件，大小上限为 32 KB。',
    'hub-certificate-untrusted': '无法验证主控的 TLS 证书。使用自建 CA 时，请导入主控提供的 PEM 证书。',
    'hub-certificate-hostname-mismatch': '主控地址的域名或 IP 与 TLS 证书不匹配。请输入证书签发给的地址。',
    'hub-certificate-date-invalid': '主控 TLS 证书已过期或尚未生效。请检查主控证书和本机时间。',
    'hub-tls-handshake-failed': '与主控的 TLS 握手失败。请核对 HTTPS 地址、端口和证书。',
    'hub-unreachable': '无法连接主控。请检查网络、主控地址和端口。',
    'hub-request-timeout': '主控响应超时。请检查网络和主控是否可用。',
    'communication-timeout': '主控响应超时。请检查网络和主控是否可用。',
    'hub-incompatible-response': '该地址未返回 Agent Hub 的健康信息。请核对主控地址。',
    'hub-incompatible-protocol': '主控协议与当前从机不兼容。请更新主控或从机。',
    'hub-does-not-support-desktop-workers': '此主控暂不支持当前类型的桌面从机。请更新主控后重试。',
    'invalid-pair-code': '配对码无效、已过期或已用过。请从主控获取新配对码。',
    'workspace-directory-required': '请输入本机上存在的项目目录的完整路径。',
    'codex-session-workspace-mismatch': '此 Codex 会话的原始项目目录已变更或无法访问。请刷新列表后重新选择。',
    'codex-session-not-found': '找不到此 Codex 会话。请刷新列表后重新选择。',
    'codex-session-not-writable': '此 Codex 会话不接受直接输入。请选择其他会话。',
    'codex-session-busy': '此 Codex 会话仍在其他进程中运行或被占用。请释放会话后重试绑定。',
    'codex-session-unavailable': '此 Codex 会话当前不可用。请选择其他会话。',
    'codex-app-server-unavailable': '无法启动本机 Codex App Server。请检查 Codex 是否可用。',
    'codex-app-server-method-unavailable': '当前 Codex App Server 缺少所需接口。请更新 Codex 后重试。',
    'already-paired-use-replace-explicitly': '此设备已配对。',
    offline: '从机尚未连接主控。请检查主控地址、证书和网络。',
  }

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
    if (!response.ok) throw Object.assign(new Error(result.error), { hubInfo: result.hub_info })
    return result
  }

  function hubPayload() {
    const payload = { hub: field('hub').value.trim() }
    const certificate = field('ca_pem').value.trim()
    if (certificate) payload.ca_pem = certificate
    return payload
  }

  function selectedSession() {
    return sessions?.find(session => session.session_id === sessionPicker.value)
  }

  function describeHub(details, payload) {
    if (JSON.stringify(payload) !== JSON.stringify(hubPayload())) return false
    describedHub = JSON.stringify(payload)
    get('hub-version').textContent = details.version || '未报告'
    get('hub-build').textContent = details.build || '未报告'
    get('hub-commit').textContent = details.commit || '未报告'
    get('hub-protocol').textContent = details.protocol_version || details.protocol || '未报告'
    get('hub-runtimes').textContent = details.worker_types.join('、') || '未报告'
    return true
  }

  function updateControls() {
    for (const element of document.querySelectorAll('button')) element.disabled = busy
    if (status) {
      const codex = status.runtime === 'codex'
      const hub = JSON.stringify(hubPayload())
      const checked = checkedHub === hub
      const selected = selectedSession()
      const existing = codex && sessionMode.value === 'existing'
      get('hub-check').hidden = !codex
      get('hub-details').hidden = !codex || describedHub !== hub
      get('pair-settings').hidden = codex && !checked
      get('pair-settings').disabled = codex && !checked
      get('codex-target').hidden = !codex
      get('existing-sessions').hidden = !existing
      get('selected-session').hidden = !existing || !selected
      get('selected-title').textContent = selected?.title || '未命名会话'
      get('selected-id').textContent = selected?.session_id || '—'
      get('workspace-field').hidden = codex && (!sessionMode.value || (existing && !selected))
      get('new-session-note').hidden = !codex || sessionMode.value !== 'new'
      const cwd = field('cwd')
      cwd.disabled = get('workspace-field').hidden
      cwd.readOnly = existing
      if (existing) cwd.value = selected?.cwd || ''
      get('pair').disabled ||= codex && (!checked || !sessionMode.value || (existing && !selected))
      get('retry').disabled ||= status.active_tasks > 0
      get('create').disabled ||= status.active_tasks > 0
      get('unpair').disabled ||= status.active_tasks > 0
      get('bind-form').querySelector('[type=submit]').disabled ||= status.active_tasks > 0
    }
  }

  function stage(id, complete, done, waiting) {
    const item = get(id)
    item.dataset.complete = complete
    item.textContent = complete ? done : waiting
  }

  function render(value) {
    status = value
    const runtime = value.runtime === 'antigravity' ? 'Antigravity' : 'Codex'
    connection.textContent = `${runtime} · ${value.connected ? '在线' : value.paired ? '离线' : '未配对'}`
    connection.dataset.connected = value.connected
    get('stages').hidden = value.runtime !== 'codex'
    stage('stage-installed', value.installed, 'Worker 已安装', '待安装')
    get('worker-build').hidden = !value.build
    get('worker-build').textContent = value.build ? `本机构建 ${value.build}` : ''
    stage('stage-paired', value.paired, '已配对', '待配对')
    stage('stage-connected', value.connected, '已连接', '待连接')
    stage('stage-ready', value.connected && value.ready, '固定会话可用', '固定会话待就绪')
    get('configuration').hidden = value.paired
    get('device').hidden = !value.paired
    get('binding').hidden = !value.paired
    get('hub').textContent = value.hub || '—'
    get('device-id').textContent = [value.name, value.device_id].filter(Boolean).join(' · ') || '—'
    get('directory').textContent = value.cwd || '—'
    get('tasks').textContent = value.active_tasks
    get('session-id').textContent = value.session_id || '—'
    get('session-title').textContent = value.session_title || (value.bound && value.runtime === 'codex' ? '未命名会话' : '—')
    get('session-directory').textContent = value.bound ? value.session_cwd || '—' : '—'
    get('session-state').textContent = value.ready ? '可用' : value.bound ? '不可用' : '尚未绑定'
    get('retry-binding').hidden = !value.pending_binding
    get('bound-session-note').hidden = value.runtime !== 'codex' || !value.bound || value.session_title !== 'DSH Codex worker'
    updateControls()
  }

  async function action(method, body, success, apply = render) {
    if (busy) return
    busy = true
    revision++
    updateControls()
    message('正在处理…')
    try {
      const result = await api(method, body)
      apply(result)
      message(typeof success === 'function' ? success(result) : success)
      if (method === 'pair') {
        pairForm.reset()
        checkedHub = undefined
        describedHub = undefined
        sessions = undefined
      }
      if (method === 'bind') get('bind-form').reset()
    } catch (error) {
      if (method === 'pair') await api('status').then(render).catch(() => {})
      if (method === 'preflight' && error.hubInfo) describeHub(error.hubInfo, body)
      message(errors[error.message] || error.message, true)
    } finally {
      busy = false
      updateControls()
    }
  }

  let reading = false
  async function refresh() {
    if (busy || reading || document.hidden) return
    reading = true
    const before = revision
    try {
      const fresh = await api('status')
      if (busy || before !== revision) return
      if (fresh.error && fresh.error !== 'desktop-session-not-bound' && (!status || fresh.error !== status.error)) {
        message(errors[fresh.error] || fresh.error, true)
      }
      render(fresh)
    } catch (error) {
      if (busy || before !== revision) return
      connection.textContent = '本机服务不可用'
      message(error.message, true)
    } finally { reading = false }
  }

  for (const key of ['hub', 'ca_pem']) field(key).addEventListener('input', updateControls)
  get('ca-file').addEventListener('change', async event => {
    const input = event.currentTarget
    const file = input.files[0]
    field('ca_pem').value = ''
    checkedHub = undefined
    describedHub = undefined
    updateControls()
    if (!file) return
    try {
      if (file.size > 32000) throw new Error('invalid-certificate')
      const text = await file.text()
      if (input.files[0] !== file) return
      field('ca_pem').value = text
      message(`已导入 ${file.name}。请检查主控。`)
    } catch {
      message(errors['invalid-certificate'], true)
    } finally { updateControls() }
  })
  function preflight() {
    if (!token || status?.runtime !== 'codex' || status.paired || !field('hub').checkValidity() || busy) return
    const payload = hubPayload()
    checkedHub = undefined
    describedHub = undefined
    void action('preflight', payload, result => {
      if (checkedHub !== JSON.stringify(hubPayload())) return ''
      return result.build ? '主控支持 Codex Worker，可以继续配对。' : '主控支持 Codex Worker，当前主控未报告构建信息。'
    }, result => {
      if (describeHub(result, payload)) checkedHub = describedHub
    })
  }
  get('preflight').addEventListener('click', preflight)
  field('hub').addEventListener('change', preflight)

  function loadSessions() {
    void action('sessions', {}, '', result => {
      const previous = sessionPicker.value
      sessions = result.sessions
      sessionPicker.replaceChildren(new Option('请选择', ''))
      for (const session of sessions) {
        sessionPicker.add(new Option(`${session.title || '未命名会话'} · ${session.cwd}`, session.session_id))
      }
      get('known-projects').replaceChildren(...[...new Set(sessions.map(session => session.cwd))].map(cwd => new Option(cwd)))
      if (sessions.some(session => session.session_id === previous)) sessionPicker.value = previous
      const summary = get('sessions-summary')
      summary.hidden = sessions.length > 0 && !result.truncated
      summary.textContent = sessions.length ? '此处显示最近的可用会话。' : '没有发现可用会话。你也可以在项目目录新建会话。'
    })
  }
  get('load-sessions').addEventListener('click', loadSessions)
  sessionMode.addEventListener('change', () => {
    field('cwd').value = ''
    updateControls()
    if (sessionMode.value && !sessions) loadSessions()
  })
  sessionPicker.addEventListener('change', updateControls)

  pairForm.addEventListener('submit', event => {
    event.preventDefault()
    const payload = { ...hubPayload(), code: field('code').value.trim(), cwd: field('cwd').value.trim() }
    const name = field('name').value.trim()
    if (name) payload.name = name
    if (status?.runtime === 'codex') {
      if (checkedHub !== JSON.stringify(hubPayload()) || get('pair').disabled) return
      payload.session_id = sessionMode.value === 'new' ? null : sessionPicker.value
    }
    void action('pair', payload, result => result.bound ? '设备已配对，固定会话已绑定。' : '设备已配对。请绑定固定会话。')
  })
  get('bind-form').addEventListener('submit', event => {
    event.preventDefault()
    const session_id = new FormData(event.currentTarget).get('session_id').trim()
    void action('bind', { session_id }, '已绑定会话。')
  })
  get('create').addEventListener('click', () => {
    if (window.confirm('新建会话并设为此设备的固定会话？')) void action('bind', { session_id: null }, '已新建并绑定会话。')
  })
  get('retry').addEventListener('click', () => {
    if (status.pending_binding) void action('bind', status.pending_binding, '已绑定会话。')
  })
  get('check').addEventListener('click', () => void action('check', {}, result => `主控已响应。往返用时 ${result.latency_ms} ms。`, () => {}))
  get('check-build').addEventListener('click', () => {
    if (!status?.hub) return
    void action('preflight', { hub: status.hub }, result => `主控构建 ${result.build || result.commit || '未报告'} · ${result.worker_types.join(' / ')}`, () => {})
  })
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
