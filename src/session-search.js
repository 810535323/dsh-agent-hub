import { requireText } from './util.js'

const STOP_WORDS = /继续|续写|接着|上次|之前|原来|已有|正在|在执行|运行中|执行|任务|会话|请用|使用|帮我|查看|一下|这个|那个|项目|目录|\b(the|and|for|with|from|that|this|task|session|thread|continue|resume|previous|existing|using|please)\b/gi

function tokenize(text) {
  const tokens = new Map()
  const cleaned = String(text || '').replace(STOP_WORDS, ' ').toLowerCase()
  for (const word of cleaned.match(/[a-z0-9_.-]{2,}|[\u3400-\u9fff]{2,}/g) || []) {
    if (/^[\u3400-\u9fff]+$/.test(word)) {
      if (word.length <= 6) tokens.set(word, Math.max(tokens.get(word) || 0, 2))
      for (let i = 0; i < word.length - 1; i++) {
        const bg = word.slice(i, i + 2)
        tokens.set(bg, Math.max(tokens.get(bg) || 0, 1))
      }
    } else {
      tokens.set(word, Math.max(tokens.get(word) || 0, 2))
    }
  }
  return tokens
}

export function extractKeywords(text, limit = 16) {
  const counts = new Map()
  const cleaned = String(text || '').replace(STOP_WORDS, ' ').toLowerCase()
  for (const word of cleaned.match(/[a-z0-9_.-]{2,}|[\u3400-\u9fff]{2,8}/g) || []) {
    if (/^[0-9]+$/.test(word)) continue
    counts.set(word, (counts.get(word) || 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, limit)
    .map(([word]) => word)
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').toLowerCase()
}

export function searchSessionCatalog(sessions, { query = '', device_id, endpoint_id, runtime, cwd, limit = 10 } = {}) {
  if (query !== '') requireText(query, 'query', 4096)
  const tokens = query ? tokenize(query) : new Map()
  const cwdNeedle = cwd ? normalizePath(cwd) : ''
  const rawQuery = query.trim().toLowerCase()

  return sessions
    .filter((entry) =>
      (!device_id || entry.device_id === device_id) &&
      (!endpoint_id || entry.endpoint_id === endpoint_id) &&
      (!runtime || entry.runtime === runtime) &&
      (!cwdNeedle || normalizePath(entry.cwd).includes(cwdNeedle))
    )
    .map((entry) => {
      if (!rawQuery) return { ...entry, relevance: entry.is_default_binding ? 1 : 0 }
      const idText = String(entry.session_id || '').toLowerCase()
      const titleText = String(entry.title || '').toLowerCase()
      const cwdText = normalizePath(entry.cwd)
      const baseName = cwdText.split('/').filter(Boolean).pop() || ''
      const kwText = (entry.keywords || []).join(' ').toLowerCase()
      const summaryText = String(entry.last_summary || '').toLowerCase()
      const deviceText = String(entry.device_name || '').toLowerCase()

      let score = 0
      if (idText === rawQuery) score += 100
      else if (idText.includes(rawQuery)) score += 40
      if (titleText && titleText.includes(rawQuery)) score += 20
      if (baseName && baseName.includes(rawQuery)) score += 18
      else if (cwdText && cwdText.includes(rawQuery)) score += 12

      for (const [token, weight] of tokens) {
        if (titleText.includes(token)) score += weight * 3
        if (baseName.includes(token)) score += weight * 3
        else if (cwdText.includes(token)) score += weight * 2
        if (kwText.includes(token)) score += weight * 2
        if (summaryText.includes(token)) score += weight
        if (deviceText.includes(token)) score += weight
      }
      return { ...entry, relevance: score }
    })
    .filter((entry) => !rawQuery || entry.relevance > 0)
    .sort((a, b) =>
      b.relevance - a.relevance ||
      String(b.last_active_at || '').localeCompare(String(a.last_active_at || '')) ||
      Number(b.online === true) - Number(a.online === true)
    )
    .slice(0, Math.min(50, Math.max(1, Number(limit) || 10)))
}
