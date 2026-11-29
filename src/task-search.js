import { TERMINAL } from './protocol.js'
import { requireText } from './util.js'

const stopWords = /继续|续写|接着|上次|之前|原来|已有|正在|在执行|运行中|执行|任务|会话|请用|使用|实现|\b(the|task|continue|resume|previous|existing)\b/gi

function keywords(query) {
  const words = new Map()
  for (const word of query.replace(stopWords, ' ').toLowerCase().match(/[a-z0-9_./:-]{2,}|[\u3400-\u9fff]{2,}/g) || []) {
    if (/^[\u3400-\u9fff]+$/.test(word)) {
      for (let i = 0; i < word.length - 1; i++) words.set(word.slice(i, i + 2), 1)
    } else words.set(word, 2)
  }
  return words
}

export function searchTasks(tasks, { query = '', endpoint_id, task_id, session_id, active_only = false, limit = 10 }) {
  if (query !== '') requireText(query, 'query', 4096)
  const tokens = keywords(query)
  return tasks.filter(task => (!endpoint_id || task.endpoint_id === endpoint_id) && (!task_id || task.id === task_id) &&
    (!session_id || task.session_id === session_id) && (!active_only || !TERMINAL.has(task.status)))
    .map(task => {
      const request = String(task.request_prompt || task.prompt || '')
      const text = request.toLowerCase()
      const relevance = task_id || session_id || query.includes(task.id) ? 100
        : [...tokens].reduce((score, [token, weight]) => score + (text.includes(token) ? weight : 0), 0)
      return { id: task.id, device_id: task.device_id, endpoint_id: task.endpoint_id, runtime: task.runtime, session_id: task.session_id,
        status: task.status, created_at: task.created_at, request_excerpt: request.slice(0, 240), relevance }
    })
    .filter(task => task_id || session_id || !query || task.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, Math.min(20, Math.max(1, Number(limit) || 10)))
}
