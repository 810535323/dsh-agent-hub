import { extname } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { fail } from './util.js'

const mimeByExtension = new Map([
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.pdf', 'application/pdf'],
  ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.zip', 'application/zip'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.csv', 'text/csv'], ['.json', 'application/json'],
])

export function sanitizeAttachmentName(value) {
  if (typeof value !== 'string' || /[\\/:\p{Cc}\p{Cf}]/u.test(value)) throw fail('attachment-path')
  const normalized = value.normalize('NFKC').trimStart()
  if (!normalized || normalized.startsWith('.') || /[\\/:]/.test(normalized) || /[. ]$/.test(normalized)) throw fail('attachment-path')
  const name = normalized.replace(/[^\p{L}\p{N}\p{M} ._-]/gu, '_')
  if (Buffer.byteLength(name) > 160 || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(name)) throw fail('attachment-path')
  return name
}

export function attachmentMime(name, allowData) {
  const ext = extname(name).toLowerCase()
  const mime = mimeByExtension.get(ext)
  if (!mime || (!allowData && (ext === '.csv' || ext === '.json'))) throw fail('attachment-type')
  return mime
}

const officeParts = new Map([
  ['.docx', 'word/document.xml'],
  ['.xlsx', 'xl/workbook.xml'],
  ['.pptx', 'ppt/presentation.xml'],
])

function hasOfficeMainPart(contentTypes, part, mime) {
  if (!contentTypes || /macroenabled|vbaproject|activex|oleobject/i.test(contentTypes)) return false
  for (const [tag] of contentTypes.matchAll(/<(?:[\w.-]+:)?Override\s[^<>]*>/g)) {
    const name = /\sPartName\s*=\s*(["'])(.*?)\1/.exec(tag)?.[2]
    const type = /\sContentType\s*=\s*(["'])(.*?)\1/.exec(tag)?.[2]
    if (name?.toLowerCase() === '/' + part && type === mime + '.main+xml') return true
  }
  return false
}

function zipDirectory(bytes) {
  if (bytes.length < 22) return null
  let end = bytes.length - 22
  const min = Math.max(0, end - 65535)
  for (; end >= min; end--) {
    if (bytes.readUInt32LE(end) === 0x06054b50 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break
  }
  if (end < min || bytes.readUInt32LE(end + 4) !== 0) return null
  const count = bytes.readUInt16LE(end + 10)
  const start = bytes.readUInt32LE(end + 16)
  if (count !== bytes.readUInt16LE(end + 8) || start + bytes.readUInt32LE(end + 12) !== end) return null
  return { count, start, end }
}

// ZIP attachments are opaque. Validate record bounds without decompressing the entries.
function isZip(bytes) {
  const directory = zipDirectory(bytes)
  if (!directory) return false
  const { count, start, end } = directory
  if (count === 0) return start === 0 && end === 0
  if (bytes.readUInt32LE(0) !== 0x04034b50) return false
  let offset = start
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50 || bytes.readUInt16LE(offset + 34) !== 0) return false
    const length = bytes.readUInt16LE(offset + 28)
    const next = offset + 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    if (!length || next > end) return false
    const local = bytes.readUInt32LE(offset + 42)
    if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 26) !== length) return false
    const data = local + 30 + length + bytes.readUInt16LE(local + 28)
    if (data + bytes.readUInt32LE(offset + 20) > start) return false
    if (!bytes.subarray(local + 30, local + 30 + length).equals(bytes.subarray(offset + 46, offset + 46 + length))) return false
    offset = next
  }
  return offset === end
}

// Inspect the ZIP directory and its bounded content-types part without extracting the document.
function isOfficeDocument(bytes, part, mime) {
  const directory = zipDirectory(bytes)
  if (!directory?.count || bytes.readUInt32LE(0) !== 0x04034b50) return false
  const { count, start, end } = directory
  let offset = start
  const names = new Set()
  let contentTypes
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return false
    const flags = bytes.readUInt16LE(offset + 8)
    const length = bytes.readUInt16LE(offset + 28)
    const next = offset + 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    if (!length || next > end || flags & 1) return false
    const name = bytes.toString('utf8', offset + 46, offset + 46 + length).toLowerCase()
    if (names.has(name) || /(^|\/)(?:\.\.?|activex|embeddings|vbaproject[^/]*)(\/|$)|[\\:\u0000]|^\/|\.(?:exe|dll|com|msi|bat|cmd|ps1|vbs|js|jar)$/i.test(name)) return false
    names.add(name)
    if (name === '[content_types].xml') {
      const local = bytes.readUInt32LE(offset + 42)
      const compressed = bytes.readUInt32LE(offset + 20)
      const size = bytes.readUInt32LE(offset + 24)
      const method = bytes.readUInt16LE(offset + 10)
      if (size > 256 * 1024 || local + 30 > offset || bytes.readUInt32LE(local) !== 0x04034b50) return false
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
      if (start + compressed > offset || ![0, 8].includes(method)) return false
      const data = bytes.subarray(start, start + compressed)
      const xml = method === 8 ? inflateRawSync(data, { maxOutputLength: 256 * 1024 }) : data
      if (xml.length !== size) return false
      contentTypes = xml.toString('utf8')
    }
    offset = next
  }
  return offset === end && names.has(part) && names.has('_rels/.rels') && hasOfficeMainPart(contentTypes, part, mime)
}

const readText = new TextDecoder('utf-8', { fatal: true })
const starts = (bytes, hex) => bytes.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'))

export function checkAttachmentType(name, mime, bytes, allowData) {
  if (attachmentMime(name, allowData) !== mime) throw fail('attachment-type')
  const ext = extname(name).toLowerCase()
  let valid
  try {
    switch (ext) {
      case '.pdf': valid = /^%PDF-\d\.\d/.test(bytes.toString('latin1', 0, 8)); break
      case '.zip': valid = isZip(bytes); break
      case '.png': valid = starts(bytes, '89504e470d0a1a0a'); break
      case '.jpg':
      case '.jpeg': valid = starts(bytes, 'ffd8ff'); break
      case '.gif': valid = ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6)); break
      case '.webp':
        valid = bytes.length >= 16 && bytes.readUInt32LE(4) + 8 === bytes.length &&
          bytes.toString('latin1', 0, 4) === 'RIFF' && /^WEBPVP8[ LX]$/.test(bytes.toString('latin1', 8, 16))
        break
      case '.docx':
      case '.xlsx':
      case '.pptx':
        valid = isOfficeDocument(bytes, officeParts.get(ext), mime)
        break
      default: {
        const text = readText.decode(bytes)
        valid = !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) && !text.startsWith('#!')
        if (mime === 'application/json') JSON.parse(text)
      }
    }
  } catch { valid = false }
  if (!valid) throw fail('attachment-type')
}
