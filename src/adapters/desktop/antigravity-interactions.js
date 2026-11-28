import { fail } from '../../util.js'
import { object } from './antigravity-acp.js'

const cancelledPermission = { outcome: { outcome: 'cancelled' } }
const cancelledForm = { action: 'cancel' }
const validOptionKinds = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always'])
const smallText = (value, bytes) => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= bytes

export function permission(params) {
  const { toolCall, options } = params
  if (!object(toolCall) || !smallText(toolCall.toolCallId, 256) || !Array.isArray(options) || !options.length) return null
  const byKind = new Map()
  const seen = new Set()
  for (const option of options) {
    if (!object(option) || !validOptionKinds.has(option.kind) || !smallText(option.optionId, 256) || typeof option.name !== 'string' || seen.has(option.optionId)) return null
    seen.add(option.optionId)
    if (!byKind.has(option.kind)) byKind.set(option.kind, option.optionId)
  }
  const args = {}
  if (typeof toolCall.title === 'string') args.title = toolCall.title
  if (typeof toolCall.kind === 'string') args.kind = toolCall.kind
  if (Array.isArray(toolCall.locations)) args.locations = toolCall.locations.filter(object).map(({ path, line }) => ({ path, line }))
  if (Object.hasOwn(toolCall, 'rawInput')) args.input = toolCall.rawInput
  if (Buffer.byteLength(JSON.stringify(args)) > 12000) return null
  const toolName = [toolCall.name, toolCall.kind, toolCall.title].find(value => smallText(value, 200)) || 'antigravity-tool'
  return {
    kind: 'approval', details: { tool_name: toolName, arguments: args }, cancelled: cancelledPermission,
    answer(value) {
      if (value !== 'allowed-once' && value !== 'rejected') throw fail('invalid-decision')
      const optionId = byKind.get(value === 'allowed-once' ? 'allow_once' : 'reject_once')
      return optionId ? { outcome: { outcome: 'selected', optionId } } : cancelledPermission
    },
  }
}

function choices(schema) {
  if (Array.isArray(schema.enum)) return schema.enum.map(value => ({ label: value, value }))
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    return (schema.oneOf || schema.anyOf).map(choice => ({ label: choice?.title ?? choice?.const, value: choice?.const }))
  }
  return []
}

function describeField(id, schema, message) {
  if (!smallText(id, 100) || !object(schema)) return null
  const { type } = schema
  if (!['string', 'boolean', 'number', 'integer', 'array'].includes(type)) return null
  // URL and formatted inputs require a dedicated user interface.
  if (schema.format != null) return null
  if (type === 'array' && (!object(schema.items) || (schema.items.type != null && schema.items.type !== 'string'))) return null
  const options = type === 'boolean' ? [{ label: 'true', value: true }, { label: 'false', value: false }]
    : type === 'array' ? choices(schema.items) : choices(schema)
  if (options.length > 10 || (type === 'array' && !options.length) || options.some(option => !smallText(option.label, 300) || (type !== 'boolean' && typeof option.value !== 'string'))) return null
  if (new Set(options.map(option => option.label)).size !== options.length) return null
  const detail = [schema.title, schema.description].filter(part => typeof part === 'string' && part.trim()).join('\n') || id
  const question = message + '\n' + detail
  if (!smallText(question, 3000)) return null
  return { id, schema, options, question: { id, question, options: options.map(({ label }) => ({ label })), multiSelect: type === 'array' } }
}

function fieldValue(field, answer) {
  const { schema, options } = field
  const { type } = schema
  const selected = Array.isArray(answer.selected) ? answer.selected : []
  const values = selected.map(label => options.find(option => option.label === label)?.value)
  if (values.includes(undefined)) throw fail('invalid-answer')
  if (type === 'array') {
    if (new Set(values).size !== values.length || values.length < (schema.minItems ?? 0) || values.length > (schema.maxItems ?? Infinity)) throw fail('invalid-answer')
    return values
  }
  if (options.length) {
    if (values.length !== 1) throw fail('invalid-answer')
    return values[0]
  }
  if (typeof answer.custom !== 'string' || Buffer.byteLength(answer.custom) > 12000) throw fail('invalid-answer')
  if (type === 'string') {
    const length = Array.from(answer.custom).length
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) throw fail('invalid-answer')
    return answer.custom
  }
  const number = Number(answer.custom)
  if (!answer.custom.trim() || !Number.isFinite(number) || (type === 'integer' && !Number.isSafeInteger(number)) || number < (schema.minimum ?? -Infinity) || number > (schema.maximum ?? Infinity)) throw fail('invalid-answer')
  return number
}

export function form(params) {
  const { mode, message, requestedSchema: schema } = params
  if (mode !== 'form' || !smallText(message, 3000) || !object(schema) || schema.type !== 'object' || !object(schema.properties)) return null
  const entries = Object.entries(schema.properties)
  if (!entries.length || entries.length > 5) return null
  const fields = entries.map(([id, value]) => describeField(id, value, message))
  if (fields.includes(null)) return null
  const required = schema.required ?? []
  if (!Array.isArray(required) || required.some(id => !fields.some(field => field.id === id))) return null
  return {
    kind: 'question', details: { questions: fields.map(field => field.question) }, cancelled: cancelledForm,
    answer(value) {
      if (!Array.isArray(value?.answers) || value.answers.some(answer => !object(answer) || !fields.some(field => field.id === answer.id))) throw fail('invalid-answer')
      const answers = new Map(value.answers.map(answer => [answer.id, answer]))
      if (answers.size !== value.answers.length || required.some(id => !answers.has(id))) throw fail('invalid-answer')
      const content = Object.fromEntries(fields.filter(field => answers.has(field.id)).map(field => [field.id, fieldValue(field, answers.get(field.id))]))
      return { action: 'accept', content }
    },
  }
}
